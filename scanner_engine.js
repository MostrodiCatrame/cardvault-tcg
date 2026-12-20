/**
 * Scanner Engine v3 — Pipeline REST Gemini strutturata, anti-riflesso e trasparente negli errori.
 *
 * Caratteristiche:
 * 1. Validazione input Base64 (pulizia prefisso data:image/...;base64, + check EMPTY_IMAGE) e API key (MISSING_API_KEY).
 * 2. Chiamata REST diretta a generativelanguage.googleapis.com/v1beta/models/...:generateContent
 *    con generationConfig: { responseMimeType: "application/json", temperature: 0.1 }.
 * 3. Estrazione JSON rigorosa { cards: [...] } (1-3 carte nello stesso scatto) con disambiguazione caratteri
 *    visivamente simili (0/O/8/B, 1/I/L, 5/S, 2/Z).
 * 4. Risoluzione incrociata Nome <-> Codice Set con fallback su ricerca per cardName e ordinamento per
 *    prefisso set / distanza di Levenshtein minima, restituendo fino a 3 candidates selezionabili.
 * 5. Errori espliciti { ok: false, errorCode, message, detail } senza messaggi generici.
 */

const { registry } = require('./tcg_architecture/contracts_and_registry');
const { inferFinishFromRarity } = require('./tcg_architecture/four_level_store');
const {
  extractScryfallPriceByFinish,
  extractScryfallImages: serviceExtractScryfallImages,
  extractScryfallMechanics
} = require('./tcg_architecture/mtg_scryfall_service');
const riftboundDotggService = require('./tcg_architecture/riftbound_dotgg_service');

const envGeminiModel = String(process.env.GEMINI_MODEL || '').trim();
const GEMINI_MODEL = envGeminiModel && envGeminiModel !== 'gemini-2.5-flash' ? envGeminiModel : 'gemini-3.1-flash-lite';
const GEMINI_FALLBACK_MODEL = GEMINI_MODEL === 'gemini-3.5-flash-lite' ? 'gemini-3.1-flash-lite' : 'gemini-3.5-flash-lite';
const GEMINI_MODEL_CHAIN = Array.from(new Set([GEMINI_MODEL, GEMINI_FALLBACK_MODEL]))
  .slice(0, 2)
  .map((model) => ({ model }));

const unavailableModels = new Set();
const GEMINI_TIMEOUT_MS = 12000;
const EXTERNAL_API_TIMEOUT_MS = 9000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const externalHttpCache = new Map();
const HTTP_CACHE_TTL_MS = 30 * 60 * 1000;
const SCRYFALL_MIN_DELAY_MS = 100;
let lastScryfallRequestAt = 0;

function ensureHttpsUrl(url) {
  const s = String(url || '').trim();
  if (!s) return '';
  return s.replace(/^http:\/\//i, 'https://');
}

function extractScryfallImages(card) {
  return serviceExtractScryfallImages(card);
}

function normalizeMtgCollectorNumber(rawNum) {
  const raw = String(rawNum || '').trim();
  if (!raw) return { raw: '', normalized: '', printedTotalY: null };
  const slashIdx = raw.indexOf('/');
  let basePart = raw;
  let printedTotalY = null;
  if (slashIdx > 0) {
    basePart = raw.slice(0, slashIdx).trim();
    const totalDigits = raw.slice(slashIdx + 1).replace(/\D/g, '');
    if (totalDigits) {
      const parsedTotal = parseInt(totalDigits, 10);
      if (Number.isFinite(parsedTotal) && parsedTotal > 0) printedTotalY = parsedTotal;
    }
  }
  const stripped = basePart.replace(/^0+(?=\d)/, '');
  return {
    raw: basePart,
    normalized: stripped || basePart,
    printedTotalY
  };
}

function deriveMtgTreatment(card) {
  const frameEffects = Array.isArray(card?.frame_effects) ? card.frame_effects : [];
  const promoTypes = Array.isArray(card?.promo_types) ? card.promo_types : [];
  const borderColor = String(card?.border_color || '').toLowerCase();
  const fullArt = Boolean(card?.full_art);

  if (borderColor === 'borderless') {
    return { treatmentLabel: 'Borderless', artVariant: 'borderless', frameEffects, promoTypes };
  }
  if (frameEffects.includes('showcase')) {
    return { treatmentLabel: 'Showcase', artVariant: 'showcase', frameEffects, promoTypes };
  }
  if (frameEffects.includes('extendedart')) {
    return { treatmentLabel: 'Extended Art', artVariant: 'extended', frameEffects, promoTypes };
  }
  if (frameEffects.includes('etched')) {
    return { treatmentLabel: 'Etched', artVariant: 'etched', frameEffects, promoTypes };
  }
  if (String(card?.frame || '') === '1997' || String(card?.frame || '') === '1993' || frameEffects.includes('retro')) {
    return { treatmentLabel: 'Retro Frame', artVariant: 'retro', frameEffects, promoTypes };
  }
  if (fullArt) {
    return { treatmentLabel: 'Full Art', artVariant: 'fullart', frameEffects, promoTypes };
  }
  if (promoTypes.length > 0 || card?.promo) {
    return { treatmentLabel: 'Promo', artVariant: 'promo', frameEffects, promoTypes };
  }
  return { treatmentLabel: 'Normal', artVariant: 'standard', frameEffects, promoTypes };
}

function formatMtgFinishLabel(fin) {
  const f = String(fin || '').toLowerCase();
  if (f === 'foil') return 'Foil';
  if (f === 'etched') return 'Etched Foil';
  return 'Non-Foil';
}

const LANGUAGE_MAP = {
  it: { label: 'Italiano (ITA)', cmId: 5, flag: '🇮🇹', short: 'IT' },
  en: { label: 'Inglese (EN)', cmId: 1, flag: '🇬🇧', short: 'EN' },
  ja: { label: 'Giapponese (JP)', cmId: 6, flag: '🇯🇵', short: 'JP' },
  de: { label: 'Tedesco (DE)', cmId: 3, flag: '🇩🇪', short: 'DE' },
  fr: { label: 'Francese (FR)', cmId: 2, flag: '🇫🇷', short: 'FR' },
  es: { label: 'Spagnolo (ES)', cmId: 4, flag: '🇪🇸', short: 'ES' },
  pt: { label: 'Portoghese (PT)', cmId: 8, flag: '🇵🇹', short: 'PT' },
  ko: { label: 'Coreano (KR)', cmId: 10, flag: '🇰🇷', short: 'KR' }
};

function createScannerError(errorCode, message, detail = '', httpStatus = 500) {
  const err = new Error(message);
  err.ok = false;
  err.errorCode = errorCode;
  err.detail = detail || message;
  err.httpStatus = httpStatus;
  err.payload = {
    ok: false,
    errorCode,
    message,
    detail: err.detail
  };
  return err;
}

function normalizePromptGameId(gameId) {
  const g = String(gameId || 'yugioh').trim().toLowerCase();
  if (g === 'mtg' || g === 'magic') return 'magic';
  if (g === 'pokemon' || g === 'pkmn') return 'pokemon';
  if (g === 'riftbound' || g === 'rfb') return 'riftbound';
  return 'yugioh';
}

function normalizeStoreGameId(gameId) {
  const g = String(gameId || 'yugioh').trim().toLowerCase();
  if (g === 'magic' || g === 'mtg') return 'mtg';
  if (g === 'pokemon' || g === 'pkmn') return 'pokemon';
  if (g === 'riftbound' || g === 'rfb') return 'riftbound';
  return 'yugioh';
}

function stripDataUrlPrefix(b64) {
  const raw = String(b64 || '').trim();
  if (!raw) return { data: '', mimeType: 'image/jpeg' };

  const match = raw.match(/^data:([^;]+);base64,(.*)$/is);
  if (match) {
    const cleanData = match[2].replace(/\s+/g, '');
    return { mimeType: match[1].trim() || 'image/jpeg', data: cleanData };
  }

  const idx = raw.indexOf(';base64,');
  if (idx !== -1 && raw.toLowerCase().startsWith('data:')) {
    const mime = raw.slice(5, idx).split(';')[0].trim() || 'image/jpeg';
    const cleanData = raw.slice(idx + 8).replace(/\s+/g, '');
    return { mimeType: mime, data: cleanData };
  }

  return { mimeType: 'image/jpeg', data: raw.replace(/\s+/g, '') };
}

async function postGeminiGenerateContent({ apiKey, model, body, timeoutMs = GEMINI_TIMEOUT_MS }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  let res;
  let raw = '';
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    });
    raw = await res.text();
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      throw createScannerError(
        'GEMINI_TIMEOUT',
        'Timeout durante la chiamata a Gemini API.',
        `Nessuna risposta entro ${timeoutMs}ms dal modello ${model}.`,
        504
      );
    }
    throw createScannerError(
      'GEMINI_NETWORK_ERROR',
      'Errore di rete durante la chiamata a Gemini API.',
      err?.message || 'Fetch error',
      502
    );
  }

  let parsed = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch (_) {
    parsed = null;
  }

  if (res.ok) {
    if (!parsed) {
      throw createScannerError(
        'GEMINI_INVALID_RESPONSE',
        'Risposta non JSON ricevuta da Gemini API.',
        `HTTP ${res.status}: ${raw.slice(0, 240)}`,
        502
      );
    }
    return parsed;
  }

  const apiErrMsg = parsed?.error?.message || raw.slice(0, 300) || `HTTP ${res.status}`;
  const apiErrStatus = parsed?.error?.status || '';
  const detail = `HTTP ${res.status}${apiErrStatus ? ` (${apiErrStatus})` : ''}: ${apiErrMsg}`;

  if (res.status === 401 || res.status === 403) {
    throw createScannerError(
      'GEMINI_AUTH_ERROR',
      'Chiave API Gemini non valida o non autorizzata.',
      detail,
      res.status
    );
  }
  if (res.status === 429 || res.status === 503) {
    throw createScannerError(
      'GEMINI_RATE_LIMIT',
      `Servizio Gemini temporaneamente non disponibile (${res.status}).`,
      detail,
      res.status
    );
  }

  throw createScannerError(
    `GEMINI_HTTP_${res.status}`,
    `Errore Gemini API (HTTP ${res.status}).`,
    detail,
    res.status >= 400 && res.status < 600 ? res.status : 502
  );
}

async function fetchHttpsJsonCached(url, timeoutMs = EXTERNAL_API_TIMEOUT_MS) {
  const cached = externalHttpCache.get(url);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        'User-Agent': 'CardVault-Scanner/3.0',
        Accept: 'application/json'
      },
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) return null;
    const parsed = await res.json();
    externalHttpCache.set(url, { data: parsed, expiresAt: Date.now() + HTTP_CACHE_TTL_MS });
    return parsed;
  } catch (_) {
    return null;
  }
}

async function fetchScryfallJson(url, timeoutMs = EXTERNAL_API_TIMEOUT_MS) {
  const cacheKey = `scry::${url}`;
  const cached = externalHttpCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  const now = Date.now();
  const elapsed = now - lastScryfallRequestAt;
  if (lastScryfallRequestAt > 0 && elapsed < SCRYFALL_MIN_DELAY_MS) {
    await sleep(SCRYFALL_MIN_DELAY_MS - elapsed);
  }
  lastScryfallRequestAt = Date.now();

  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        'User-Agent': 'CardVaultTCG/1.0',
        Accept: 'application/json'
      },
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) return null;
    const parsed = await res.json();
    externalHttpCache.set(cacheKey, { data: parsed, expiresAt: Date.now() + HTTP_CACHE_TTL_MS });
    return parsed;
  } catch (_) {
    return null;
  }
}

function buildGeminiPrompts(promptGameId) {
  const gameHints = {
    yugioh:
      'Yu-Gi-Oh!: title at top; setCode + collectorNumber below artwork right (e.g. setCode "LDS2", collectorNumber "IT001" or "EN001") or bottom-left for Pendulum; 8-digit passcode at bottom-left corner (e.g. "84192580"); edition ("1st Edition", "1a Edizione", "Limited Edition", "Unlimited") near set code or bottom-left.',
    pokemon:
      'Pokémon: title at top; setCode at bottom-left/right (e.g. "SV04", "MEW", "SWSH12", "SVP") and collectorNumber as fraction (e.g. "123/198") or promo number.',
    magic:
      'Magic: The Gathering: title at top-left; 3-char setCode at bottom-left (e.g. "M21", "MH3", "BLB") alongside language (EN/IT/FR/DE/ES/PT/JP) and collectorNumber (e.g. "0042" or "42/280").',
    riftbound:
      'Riftbound: title at top; setCode and collectorNumber in the card footer.'
  };

  if (promptGameId === 'magic') {
    const mtgSystemInstruction =
      'You are a high-precision Magic: The Gathering (MTG) Trading Card OCR engine tolerant to glare, foil reflections, Showcase/Borderless/Secret Lair layouts, and slight tilt. ' +
      'Read ONLY the single main, largest, most central card in the frame; ignore any secondary, partial, or background cards and ignore flavor/rules body text. ' +
      'CRITICAL CHARACTER DISAMBIGUATION for bottom-left setCode and collectorNumber: ' +
      'never confuse 0 vs O vs 8 vs B, 1 vs I vs L, 5 vs S, 2 vs Z. ' +
      'Never hallucinate unreadable characters: if glare or cropping hides part of a code, leave that field as "" and set collectorConfidence to "low" or "medium". ' +
      'Return STRICT JSON only matching: ' +
      '{ "cards": [{ "name": "", "cardName": "", "englishName": "", "setCode": "", "collectorNumber": "", "rarityLetter": "", "bottomSymbol": "", "language": "", "looksExtendedArt": false, "collectorConfidence": "high|medium|low", "confidence": "high|medium|low" }] }.';

    const mtgUserPrompt =
      'Active gameId: "magic". Magic: The Gathering card OCR. ' +
      'Inspect the bottom-left footer AND the card title carefully and return STRICT JSON: ' +
      '{ "cards": [{ ' +
      '"name": "main card title (even if stylized, vertical, moved for Showcase/Borderless/Secret Lair, or with subtitle/flavor name)", ' +
      '"cardName": "same exact printed title on the card", ' +
      '"englishName": "official English card name if known/deducible, else same as name", ' +
      '"setCode": "3-4 char set code at bottom-left (e.g. FRA, MH3, FDN, BLB), or empty string if absent/unreadable", ' +
      '"collectorNumber": "collector number at bottom-left preserving any letter/symbol suffix or slash (e.g. 0125, 125/291, 125a, 125★)", ' +
      '"rarityLetter": "single rarity letter next to collectorNumber (C, U, R, M, S, P) or empty string", ' +
      '"bottomSymbol": "\\"star\\" if ★ appears between setCode and language, \\"dot\\" if • appears, otherwise empty string", ' +
      '"language": "language code at bottom-left (EN, IT, DE, FR, ES, JP, PT, KO) or deduced from card text", ' +
      '"looksExtendedArt": "boolean: true if Borderless, Extended Art, Full Art, or Showcase", ' +
      '"collectorConfidence": "high|medium|low reliability of reading the bottom-left footer", ' +
      '"confidence": "high|medium|low overall confidence" ' +
      '}] }.';

    return { systemInstruction: mtgSystemInstruction, userPrompt: mtgUserPrompt };
  }

  if (promptGameId === 'riftbound') {
    const rbSystemInstruction =
      'You are a high-precision Riftbound TCG Trading Card OCR engine tolerant to glare, foil reflections, full-art/alt-art layouts, and slight tilt. ' +
      'Read ONLY the single main, largest, most central card in the frame; ignore any secondary, partial, or background cards and ignore effect/flavor body text. ' +
      'CRITICAL CHARACTER DISAMBIGUATION for bottom-left setCode and collectorNumber: ' +
      'never confuse 0 vs O vs 8 vs B, 1 vs I vs L, 5 vs S, 2 vs Z. ' +
      'Never hallucinate unreadable characters: if glare or cropping hides part of a code, leave that field as "" and set collectorConfidence to "low" or "medium". ' +
      'Preserve any trailing letter suffix on collectorNumber (e.g. "020a/167", "029a"): NEVER truncate the letter "a". ' +
      'On Alternate Art cards the bottom-right rarity gem may still show the base rarity (e.g. orange pentagon Epic), so the letter suffix ("a") in collectorNumber takes precedence over the gem to identify Alternate Art. ' +
      'Return STRICT JSON only matching: ' +
      '{ "cards": [{ "name": "", "setCode": "", "collectorNumber": "", "setTotal": "", "rarityHint": "", "bottomSymbol": "", "language": "EN", "collectorConfidence": "high|medium|low", "confidence": "high|medium|low" }] }.';

    const rbUserPrompt =
      'Active gameId: "riftbound". Riftbound TCG card OCR. ' +
      'Inspect the bottom-left corner AND the card title at the center of the card carefully and return STRICT JSON: ' +
      '{ "cards": [{ ' +
      '"name": "main card name read at the center of the card (handle multi-line titles, Name - Subtitle format, and full-art/alt-art cards)", ' +
      '"setCode": "3-4 char set code at bottom-left (e.g. OGN, SFD, UNL, LGC, VEN, RAD), or empty string if absent/unreadable", ' +
      '"collectorNumber": "collector number at bottom-left preserving ANY letter/symbol suffix or slash (e.g. 020a/167, 029a, 029/221, 255, R02A, 029★) — NEVER truncate trailing letter suffixes like a", ' +
      '"setTotal": "numeric denominator after the slash if visible (e.g. 167 from 020a/167, or 221 from 029/221), else empty string", ' +
      '"rarityHint": "visible rarity or symbol if readable (note: Alternate Art cards keep the base rarity gem, so rely on the collectorNumber suffix a), else empty string", ' +
      '"bottomSymbol": "\\"star\\" if ★/foil/special stamp appears at bottom, \\"dot\\" if • appears, otherwise empty string", ' +
      '"language": "language code if readable (EN, IT, CN, JP, etc.), default EN", ' +
      '"collectorConfidence": "high|medium|low reliability of reading the bottom-left corner", ' +
      '"confidence": "high|medium|low overall confidence" ' +
      '}] }.';

    return { systemInstruction: rbSystemInstruction, userPrompt: rbUserPrompt };
  }

  const systemInstruction =
    'You are a high-precision Trading Card Game (TCG) OCR engine tolerant to glare, foil reflections, and slight tilt. ' +
    'Read ONLY the single main, largest, most central card in the frame; ignore any secondary, partial, or background cards and ignore lore/effect body text. ' +
    'CRITICAL CHARACTER DISAMBIGUATION for setCode, collectorNumber, and passcode: ' +
    'never confuse visually similar characters: 0 vs O vs 8 vs B, 1 vs I vs L, 5 vs S, 2 vs Z. ' +
    'Carefully inspect glyph geometry (0 is narrow oval, O is round, 8 has two closed loops, B has a straight left stem; ' +
    '1 has top flag/base serif, I is a straight bar, L has bottom horizontal bar; 5 has flat top bar, S is curved; 2 has curved top + flat base, Z has sharp diagonal). ' +
    'Never hallucinate unreadable characters: if glare hides part of a code, leave that part empty and set confidence to "low" or "medium". ' +
    'Return STRICT JSON only matching: ' +
    '{ "cards": [{ "cardName": "", "englishName": "", "setCode": "", "collectorNumber": "", "passcode": "", "language": "", "edition": "", "looksExtendedArt": false, "confidence": "high|medium|low" }] }.';

  const userPrompt =
    `Active gameId: "${promptGameId}". ${gameHints[promptGameId] || ''} ` +
    'Extract ONLY the main largest central card in the frame into JSON: ' +
    '{ "cards": [{ "cardName": "exact printed title on the card (e.g. A BAO A QU, L\'OMBRA SENZA LUCE)", "englishName": "official English TCG name (e.g. A Bao A Qu, the Lightless Shadow)", "setCode": "set prefix only, e.g. SUDA, LDS2, L26D, M21, SV04", "collectorNumber": "e.g. IT049, ITX11, IT001, 042, 123/198", "passcode": "8-digit Yu-Gi-Oh! passcode at bottom-left if visible (e.g. 84192580), else empty", "language": "it|en|ja|de|fr|es|pt|ko", "edition": "1st Edition|Unlimited|Limited Edition|Standard", "looksExtendedArt": "boolean: true if the artwork extends beyond the classic frame / is full or extended art, else false", "confidence": "high|medium|low" }] }.';

  return { systemInstruction, userPrompt };
}

function normalizeLanguageIso(rawLang) {
  const s = String(rawLang || '').trim().toLowerCase();
  if (!s) return 'it';
  if (LANGUAGE_MAP[s]) return s;
  if (s === 'jp' || s.startsWith('ja') || s.includes('giapp') || s.includes('japan')) return 'ja';
  if (s.startsWith('en') || s.includes('ingl') || s.includes('eng')) return 'en';
  if (s.startsWith('it')) return 'it';
  if (s.startsWith('de') || s.includes('ted') || s.includes('ger')) return 'de';
  if (s.startsWith('fr')) return 'fr';
  if (s.startsWith('es') || s === 'sp' || s.includes('spa')) return 'es';
  if (s.startsWith('pt') || s.includes('port')) return 'pt';
  if (s.startsWith('ko') || s === 'kr' || s.includes('cor') || s.includes('kor')) return 'ko';
  return 'it';
}

function normalizeConfidence(rawConf) {
  const c = String(rawConf || '').trim().toLowerCase();
  if (c === 'high' || c === 'medium' || c === 'low') return c;
  return 'medium';
}

function normalizeEdition(gameId, rawEdition) {
  const ed = String(rawEdition || '').trim();
  if (/limit/i.test(ed)) return 'Limited Edition';
  if (/1st|1[ªa°]?\s*ed/i.test(ed)) return '1st Edition';
  if (/unlim/i.test(ed)) return 'Unlimited';
  if (gameId === 'mtg' || gameId === 'riftbound') return 'Standard';
  return ed || 'Unlimited';
}

function parseCardEntry(gameId, rawCard) {
  const storeGameId = normalizeStoreGameId(gameId);
  const cardName = String(rawCard?.cardName || rawCard?.name || rawCard?.englishName || '').trim();
  const englishName = String(rawCard?.englishName || rawCard?.enName || cardName).trim();
  const rawSet = String(rawCard?.setCode || '').trim();
  const rawNum = String(rawCard?.collectorNumber || '').trim();
  const confLabel = normalizeConfidence(rawCard?.confidence);
  const nameConfidence = confLabel === 'high' ? 0.95 : confLabel === 'medium' ? 0.72 : 0.45;

  let setCode = null;
  let collectorNumber = null;
  let printedTotalY = null;
  let setTotal = null;
  let isAltArt = false;
  let artVariant = null;
  let numericCollectorNumber = null;
  let fullPrintedCode = null;
  let languageIso = rawCard?.language
    ? normalizeLanguageIso(rawCard.language)
    : (storeGameId === 'riftbound' ? 'en' : 'it');

  const combined = [rawSet, rawNum].filter(Boolean).join(rawSet.includes('-') || !rawNum ? '' : '-');

  if (storeGameId === 'yugioh') {
    const ygoMatch = /\b([A-Z0-9]{2,6})-(IT|EN|DE|FR|SP|ES|PT|JP|AE|KR|[IEGFS])([A-Z]{0,2}\d{1,4})\b/i.exec(combined);
    if (ygoMatch) {
      setCode = ygoMatch[1].toUpperCase();
      const langPart = ygoMatch[2].toUpperCase();
      collectorNumber = ygoMatch[3].toUpperCase();
      fullPrintedCode = `${setCode}-${langPart}${collectorNumber}`;
      const langMap = { IT: 'it', I: 'it', EN: 'en', E: 'en', AE: 'en', DE: 'de', G: 'de', FR: 'fr', F: 'fr', SP: 'es', ES: 'es', S: 'es', PT: 'pt', JP: 'ja', KR: 'ko' };
      if (langMap[langPart] && !rawCard?.language) languageIso = langMap[langPart];
    } else {
      if (rawSet) setCode = rawSet.replace(/[^A-Z0-9]/gi, '').toUpperCase() || null;
      if (rawNum) {
        const numMatch = /^(IT|EN|DE|FR|SP|ES|PT|JP|AE|KR|[IEGFS])?([A-Z]{0,2}\d{1,4})$/i.exec(rawNum);
        if (numMatch) {
          collectorNumber = numMatch[2].toUpperCase();
          if (numMatch[1] && !rawCard?.language) {
            const langMap = { IT: 'it', I: 'it', EN: 'en', E: 'en', AE: 'en', DE: 'de', G: 'de', FR: 'fr', F: 'fr', SP: 'es', ES: 'es', S: 'es', PT: 'pt', JP: 'ja', KR: 'ko' };
            if (langMap[numMatch[1].toUpperCase()]) languageIso = langMap[numMatch[1].toUpperCase()];
          }
        } else {
          collectorNumber = rawNum.toUpperCase();
        }
      }
    }
  } else if (storeGameId === 'mtg') {
    if (rawSet) setCode = rawSet.replace(/[^A-Z0-9]/gi, '').toUpperCase() || null;
    const normMtg = normalizeMtgCollectorNumber(rawNum);
    if (normMtg.raw) {
      collectorNumber = normMtg.normalized;
      if (normMtg.printedTotalY) printedTotalY = normMtg.printedTotalY;
    }
  } else if (storeGameId === 'pokemon') {
    if (rawSet) setCode = rawSet.replace(/[^A-Z0-9]/gi, '').toUpperCase() || null;
    const frac = /\b([A-Z]{0,2}\d{1,3})\/([A-Z]{0,2}\d{1,3})\b/i.exec(rawNum);
    if (frac) {
      collectorNumber = frac[1].toUpperCase();
      const total = parseInt(frac[2].replace(/\D/g, ''), 10);
      if (!Number.isNaN(total)) printedTotalY = total;
    } else if (rawNum) {
      collectorNumber = rawNum.toUpperCase();
    }
  } else if (storeGameId === 'riftbound') {
    if (rawSet) setCode = rawSet.replace(/[^A-Z0-9]/gi, '').toUpperCase() || null;
    const normRift = riftboundDotggService.normalizeRiftboundCollectorNumber(rawNum, setCode || '');
    const rawSetTotalDigits = String(rawCard?.setTotal || '').replace(/\D/g, '');
    const parsedSetTotal = rawSetTotalDigits ? parseInt(rawSetTotalDigits, 10) : null;
    if (normRift.printedTotalY) {
      setTotal = normRift.printedTotalY;
      printedTotalY = normRift.printedTotalY;
    } else if (Number.isFinite(parsedSetTotal) && parsedSetTotal > 0) {
      setTotal = parsedSetTotal;
      printedTotalY = parsedSetTotal;
    }
    if (normRift.raw) {
      collectorNumber = normRift.base || normRift.raw.toUpperCase();
      const altMatch = /^0*(\d+)a$/i.exec(normRift.base || '');
      if (altMatch) {
        isAltArt = true;
        artVariant = 'alternate_art';
        numericCollectorNumber = parseInt(altMatch[1], 10);
      } else {
        const numMatch = /^0*(\d+)/.exec(normRift.base || '');
        if (numMatch) numericCollectorNumber = parseInt(numMatch[1], 10);
      }
      if (setCode && collectorNumber) fullPrintedCode = `${setCode}-${collectorNumber}`;
    }
  } else {
    if (rawSet) setCode = rawSet.replace(/[^A-Z0-9]/gi, '').toUpperCase() || null;
    if (rawNum) collectorNumber = rawNum.toUpperCase();
  }

  const rawPasscode = String(rawCard?.passcode || '').replace(/\s+/g, '').trim();
  const passcode8Digit = /^\d{8}$/.test(rawPasscode) ? rawPasscode : null;
  const looksExtendedArt = typeof rawCard?.looksExtendedArt === 'boolean'
    ? rawCard.looksExtendedArt
    : (String(rawCard?.looksExtendedArt || '').toLowerCase() === 'true'
      ? true
      : (String(rawCard?.looksExtendedArt || '').toLowerCase() === 'false' ? false : null));

  const rawRarityLetter = String(rawCard?.rarityLetter || '').trim().toUpperCase();
  const rarityLetter = /^[CURMSP]$/.test(rawRarityLetter) ? rawRarityLetter : '';
  const rawBottomSym = String(rawCard?.bottomSymbol || '').trim().toLowerCase();
  const bottomSymbol = (rawBottomSym === 'star' || rawBottomSym === '★')
    ? 'star'
    : (rawBottomSym === 'dot' || rawBottomSym === '•')
      ? 'dot'
      : '';
  const collectorConfidence = rawCard?.collectorConfidence
    ? normalizeConfidence(rawCard.collectorConfidence)
    : confLabel;

  return {
    printedName: cardName,
    canonicalEnglishName: englishName,
    nameConfidence,
    confidence: confLabel,
    collectorConfidence,
    footerConfidence: setCode ? (collectorConfidence === 'high' ? 0.95 : collectorConfidence === 'medium' ? 0.75 : 0.45) : 0.4,
    passcode8Digit,
    hpNumber: Number(rawCard?.hp) > 0 ? Number(rawCard.hp) : null,
    setCode,
    collectorNumber,
    rawCollectorNumber: storeGameId === 'mtg'
      ? normalizeMtgCollectorNumber(rawNum).raw
      : (storeGameId === 'riftbound' ? (rawNum || null) : null),
    rarityLetter,
    rarityHint: String(rawCard?.rarityHint || '').trim(),
    bottomSymbol,
    fullPrintedCode,
    printedTotalY,
    setTotal,
    isAltArt,
    artVariant,
    numericCollectorNumber,
    languageIso,
    edition: normalizeEdition(storeGameId, rawCard?.edition),
    observedFinish: String(rawCard?.finish || '').trim(),
    looksExtendedArt,
    matchedZones: {
      ...(setCode ? { setCode: 'structured_ocr' } : {}),
      ...(collectorNumber ? { collectorNumber: 'structured_ocr' } : {})
    }
  };
}

/**
 * Compatibilità con /api/scanner/lookup-code
 */
function parseMultiRoiByGame(gameId, rawScan) {
  if (rawScan && Array.isArray(rawScan.cards) && rawScan.cards.length > 0) {
    return parseCardEntry(gameId, rawScan.cards[0]);
  }
  if (rawScan && ('cardName' in rawScan || ('setCode' in rawScan && !('multiRoiReadings' in rawScan)))) {
    return parseCardEntry(gameId, rawScan);
  }
  const fixed = rawScan?.fixedAnchors || {};
  const rois = rawScan?.multiRoiReadings || {};
  return parseCardEntry(gameId, {
    cardName: fixed.printedName || '',
    enName: fixed.canonicalEnglishName || fixed.printedName || '',
    setCode: rois.ygoSetStandard || rois.footerModernLeft || '',
    collectorNumber: rois.ygoSetPendulum || rois.footerSecondary || '',
    language: rawScan?.languageIsoGuess || 'it',
    edition: rois.ygoEditionPre2014 || rois.ygoEditionPost2014 || '',
    confidence: Number(fixed.nameConfidence) >= 0.85 ? 'high' : 'medium',
    passcode: fixed.passcode8Digit || '',
    hp: fixed.hpNumber || 0,
    finish: rawScan?.observedFinishGuess || ''
  });
}

function normalizeCardNameForCompare(name) {
  return String(name || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function levenshteinDistance(a, b) {
  const s1 = String(a || '');
  const s2 = String(b || '');
  if (s1 === s2) return 0;
  if (!s1.length) return s2.length;
  if (!s2.length) return s1.length;

  const dp = Array.from({ length: s1.length + 1 }, () => new Array(s2.length + 1).fill(0));
  for (let i = 0; i <= s1.length; i++) dp[i][0] = i;
  for (let j = 0; j <= s2.length; j++) dp[0][j] = j;

  for (let i = 1; i <= s1.length; i++) {
    for (let j = 1; j <= s2.length; j++) {
      const cost = s1[i - 1] === s2[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[s1.length][s2.length];
}

function namesMatchFuzzy(ocrName, catalogName) {
  const na = normalizeCardNameForCompare(ocrName);
  const nb = normalizeCardNameForCompare(catalogName);
  if (!na || !nb) return true;
  if (na === nb || na.includes(nb) || nb.includes(na)) return true;

  const tokensA = na.split(' ').filter((t) => t.length >= 2);
  const tokensB = nb.split(' ').filter((t) => t.length >= 2);
  if (tokensA.length > 0 && tokensB.length > 0) {
    const setB = new Set(tokensB);
    const hits = tokensA.filter((t) => setB.has(t)).length;
    if (hits / Math.max(tokensA.length, tokensB.length) >= 0.6) return true;
  }

  const maxLen = Math.max(na.length, nb.length);
  const maxDist = Math.max(2, Math.floor(maxLen * 0.25));
  return levenshteinDistance(na, nb) <= maxDist;
}

function sanitizeYgoRarity(rawRarity, fallback = 'Common') {
  const s = String(rawRarity || '').trim();
  if (!s || /^\d+$/.test(s)) return fallback;
  return s;
}

function scoreAndSortSetsByCodeSimilarity(items, ocrSetCode, ocrCollectorNumber, extractFn) {
  const targetSet = String(ocrSetCode || '').toUpperCase().trim();
  const targetNum = String(ocrCollectorNumber || '').toUpperCase().trim();
  const targetFull = targetSet && targetNum ? `${targetSet}-${targetNum}` : targetSet || targetNum;

  return items
    .map((item, idx) => {
      const { setCode = '', collectorNumber = '' } = extractFn(item) || {};
      const itemSet = String(setCode || '').toUpperCase().trim();
      const itemNum = String(collectorNumber || '').toUpperCase().trim();
      const itemFull = itemSet && itemNum ? `${itemSet}-${itemNum}` : itemSet || itemNum;

      const exactMatch = Boolean(targetSet && itemSet === targetSet && (!targetNum || itemNum === targetNum));
      const prefixMatch = Boolean(targetSet && itemSet && (itemSet === targetSet || itemSet.startsWith(targetSet) || targetSet.startsWith(itemSet)));
      const prefixDist = targetSet && itemSet ? levenshteinDistance(itemSet, targetSet) : 99;
      const fullCodeDist = targetFull && itemFull ? levenshteinDistance(itemFull, targetFull) : 99;

      return { item, idx, exactMatch, prefixMatch, prefixDist, fullCodeDist };
    })
    .sort((a, b) => {
      if (a.exactMatch !== b.exactMatch) return a.exactMatch ? -1 : 1;
      if (a.prefixMatch !== b.prefixMatch) return a.prefixMatch ? -1 : 1;
      if (a.prefixDist !== b.prefixDist) return a.prefixDist - b.prefixDist;
      if (a.fullCodeDist !== b.fullCodeDist) return a.fullCodeDist - b.fullCodeDist;
      return a.idx - b.idx;
    });
}

function conceptMatchesOcrName(concept, ...ocrNames) {
  const names = ocrNames.map((n) => String(n || '').trim()).filter(Boolean);
  if (names.length === 0 || !concept) return true;
  const candidates = [concept.canonicalName, ...Object.values(concept.localizedNames || {})].filter(Boolean);
  if (candidates.length === 0) return true;
  return names.some((ocrName) => candidates.some((cName) => namesMatchFuzzy(ocrName, cName)));
}

async function extractCardIdentityAndRoi({ imageBase64, activeGameId = 'yugioh', geminiApiKey }) {
  const img = stripDataUrlPrefix(imageBase64);
  if (!img.data) {
    throw createScannerError(
      'EMPTY_IMAGE',
      'Immagine vuota o non valida.',
      'Il campo imageBase64 è vuoto dopo la rimozione del prefisso data:image/...;base64,.',
      400
    );
  }

  const resolvedApiKey = String(process.env.GEMINI_API_KEY || geminiApiKey || '').trim();
  if (!resolvedApiKey) {
    throw createScannerError(
      'MISSING_API_KEY',
      'API Key Gemini mancante.',
      'Imposta process.env.GEMINI_API_KEY o salva la chiave tramite /api/scanner/set-gemini-key.',
      400
    );
  }

  const promptGameId = normalizePromptGameId(activeGameId);
  const storeGameId = normalizeStoreGameId(activeGameId);
  const { systemInstruction, userPrompt } = buildGeminiPrompts(promptGameId);

  const requestBody = {
    systemInstruction: {
      parts: [{ text: systemInstruction }]
    },
    contents: [
      {
        role: 'user',
        parts: [
          { text: userPrompt },
          {
            inlineData: {
              mimeType: img.mimeType,
              data: img.data
            }
          }
        ]
      }
    ],
    generationConfig: {
      responseMimeType: 'application/json',
      temperature: 0.1
    }
  };

  let responseJson = null;
  let modelUsed = GEMINI_MODEL;
  let lastModelErr = null;
  const activeChain = GEMINI_MODEL_CHAIN.filter((e) => !unavailableModels.has(e.model));
  const chainToTry = activeChain.length > 0 ? activeChain : GEMINI_MODEL_CHAIN;

  for (let i = 0; i < chainToTry.length; i += 1) {
    const entry = chainToTry[i];
    const isGemini3 = /^gemini-3/i.test(entry.model);
    const supportsMinimal = /^gemini-3\.(1|5|6)/i.test(entry.model) || entry.model === 'gemini-3-flash-preview';
    const modelBody = isGemini3
      ? {
          ...requestBody,
          generationConfig: {
            ...requestBody.generationConfig,
            thinkingConfig: { thinkingLevel: supportsMinimal ? 'minimal' : 'low' }
          }
        }
      : requestBody;

    try {
      responseJson = await postGeminiGenerateContent({
        apiKey: resolvedApiKey,
        model: entry.model,
        body: modelBody,
        timeoutMs: GEMINI_TIMEOUT_MS
      });
      modelUsed = entry.model;
      break;
    } catch (err) {
      lastModelErr = err;
      const hasFallback = i < chainToTry.length - 1;
      if (err?.errorCode === 'GEMINI_HTTP_404' && hasFallback) {
        unavailableModels.add(entry.model);
        continue;
      }
      if ((err?.errorCode === 'GEMINI_RATE_LIMIT' || err?.errorCode === 'GEMINI_TIMEOUT') && hasFallback) {
        await sleep(200);
        continue;
      }
      throw err;
    }
  }
  if (!responseJson) {
    throw lastModelErr;
  }

  const parts = responseJson?.candidates?.[0]?.content?.parts || [];
  const rawText = parts.map((p) => p.text || '').join('').trim();
  if (!rawText) {
    const blockReason = responseJson?.promptFeedback?.blockReason || responseJson?.candidates?.[0]?.finishReason || 'EMPTY_CONTENT';
    throw createScannerError(
      'GEMINI_EMPTY_RESPONSE',
      'Gemini non ha restituito testo OCR.',
      `Motivo: ${blockReason}`,
      502
    );
  }

  const fenceMatch = rawText.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const cleanedText = (fenceMatch ? fenceMatch[1] : rawText)
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  let parsedPayload;
  try {
    parsedPayload = JSON.parse(cleanedText);
  } catch (parseErr) {
    const match = cleanedText.match(/\{[\s\S]*\}/);
    if (match) {
      try {
        parsedPayload = JSON.parse(match[0]);
      } catch (innerErr) {
        throw createScannerError(
          'GEMINI_JSON_PARSE_ERROR',
          'Risposta JSON di Gemini non valida.',
          `${innerErr.message} | Raw: ${cleanedText.slice(0, 200)}`,
          502
        );
      }
    } else {
      throw createScannerError(
        'GEMINI_JSON_PARSE_ERROR',
        'Risposta Gemini non in formato JSON.',
        `${parseErr.message} | Raw: ${cleanedText.slice(0, 200)}`,
        502
      );
    }
  }

  const rawCards = Array.isArray(parsedPayload?.cards)
    ? parsedPayload.cards
    : parsedPayload?.cardName || parsedPayload?.englishName
      ? [parsedPayload]
      : [];

  if (rawCards.length === 0) {
    throw createScannerError(
      'NO_CARD_DETECTED',
      'Nessuna carta rilevata nell\'immagine.',
      'Gemini ha restituito un array "cards" vuoto.',
      422
    );
  }

  const parsedCards = rawCards.slice(0, 3).map((c) => parseCardEntry(storeGameId, c));
  const primary = {
    ...parsedCards[0],
    modelUsed,
    detectedCards: parsedCards
  };

  if (!primary.printedName && !primary.setCode) {
    throw createScannerError(
      'UNREADABLE_CARD',
      'Impossibile leggere nome e codice set della carta.',
      'Sia cardName che setCode risultano vuoti nella risposta OCR.',
      422
    );
  }

  const roiSignature = [
    primary.edition.includes('1') ? 0.9 : 0.1,
    primary.confidence === 'high' ? 0.9 : 0.4,
    0.1,
    0.0,
    0.0,
    primary.edition.includes('1') ? 0.9 : 0.1
  ];

  return {
    extracted: primary,
    roiSignature
  };
}

const pendingCardTraderJobs = new Map();
let cardTraderFlushTimer = null;

function storeHasVariant(store, variantId) {
  return Boolean(store && store.data && store.data.variants && store.data.variants[variantId]);
}

function scheduleAsyncCardTraderEnrichment(variantsToRefresh, langLabel, catalogStore, helpers) {
  if (!helpers?.fetchCardTraderPrice || !Array.isArray(variantsToRefresh) || variantsToRefresh.length === 0) {
    return;
  }
  for (const v of variantsToRefresh.slice(0, 2)) {
    if (normalizeStoreGameId(v?.gameId) === 'mtg') continue;
    if (v.priceCache?.ctTrend > 0 && v.priceCache?.ttlExpiresAt > Date.now()) continue;
    pendingCardTraderJobs.set(v.variantId, { v, langLabel, catalogStore, helpers });
  }
  if (pendingCardTraderJobs.size === 0) return;

  if (cardTraderFlushTimer) clearTimeout(cardTraderFlushTimer);
  cardTraderFlushTimer = setTimeout(async () => {
    const jobs = Array.from(pendingCardTraderJobs.values());
    pendingCardTraderJobs.clear();
    let changed = false;
    for (const { v, langLabel: lLabel, catalogStore: store, helpers: h } of jobs) {
      if (normalizeStoreGameId(v?.gameId) === 'mtg') continue;
      try {
        const ctRes = await h.fetchCardTraderPrice({
          gameId: v.gameId || 'yugioh',
          blueprintId: v.externalIds?.cardtraderBlueprintId || null,
          code: v.printedCode,
          setCode: v.setCode || '',
          artVariant: v.artVariant || '',
          name: v.name,
          englishName: v.englishName,
          expansion: v.expansion,
          rarity: v.rarity,
          edition: v.edition || '1st Edition',
          language: lLabel,
          condition: 'Near Mint'
        });
        if (ctRes?.success && storeHasVariant(store, v.variantId)) {
          const target = store.data.variants[v.variantId];
          target.externalIds = {
            ...(target.externalIds || {}),
            ...(ctRes.blueprintId ? { cardtraderBlueprintId: ctRes.blueprintId } : {})
          };
          target.priceCache = {
            ...(target.priceCache || {}),
            ctMin: ctRes.minPrice || 0,
            ctTrend: ctRes.trendPrice || 0,
            cmTrend: target.priceCache?.cmTrend || Number(((ctRes.trendPrice || 0) * 0.96).toFixed(2)),
            cmMin: target.priceCache?.cmMin || Number(((ctRes.minPrice || 0) * 0.95).toFixed(2)),
            marketAvgEur: ctRes.trendPrice || target.priceCache?.cmTrend || 0,
            updatedAt: new Date().toISOString(),
            ttlExpiresAt: Date.now() + 12 * 60 * 60 * 1000
          };
          changed = true;
        }
      } catch (err) {
        console.error(`[CT_ERROR] code=${v?.printedCode || ''} msg=${err?.message || String(err)}`);
      }
    }
    if (changed && jobs[0]?.catalogStore) jobs[0].catalogStore.save();
  }, 4500);
}

async function findYgoCardByName(searchTerm, languageParam = '') {
  const cleanTerm = String(searchTerm || '').trim();
  if (!cleanTerm) return null;
  const langQuery = languageParam ? `language=${encodeURIComponent(languageParam)}&` : '';

  const tryFname = async (term) => {
    const q = String(term || '').trim();
    if (!q || q.length < 3) return null;
    const res = await fetchHttpsJsonCached(
      `https://db.ygoprodeck.com/api/v7/cardinfo.php?${langQuery}fname=${encodeURIComponent(q)}`
    );
    if (res?.data?.[0]) {
      return res.data.find((c) => namesMatchFuzzy(cleanTerm, c.name)) || res.data[0];
    }
    return null;
  };

  // 1. Ricerca diretta con fname=...
  const directMatch = await tryFname(cleanTerm);
  if (directMatch) return directMatch;

  // 2. Match parziale se il nome contiene virgole o apostrofi
  if (/[,''’`"]/.test(cleanTerm)) {
    const partialCandidates = [];
    if (cleanTerm.includes(',')) {
      const beforeComma = cleanTerm.split(',')[0].trim();
      if (beforeComma.length >= 3) partialCandidates.push(beforeComma);
    }
    const strippedPunct = cleanTerm.replace(/[,''’`"]/g, ' ').replace(/\s+/g, ' ').trim();
    if (strippedPunct && strippedPunct !== cleanTerm) {
      partialCandidates.push(strippedPunct);
    }
    const noApostropheChunks = cleanTerm
      .split(/[,''’`"]/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 4)
      .sort((a, b) => b.length - a.length);
    for (const chunk of noApostropheChunks) {
      if (!partialCandidates.includes(chunk)) partialCandidates.push(chunk);
    }

    for (const partial of partialCandidates) {
      const partialMatch = await tryFname(partial);
      if (partialMatch) return partialMatch;
    }
  }

  // 3. Fallback sul token più lungo
  const longestToken = cleanTerm
    .replace(/[,''’`"]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3)
    .sort((a, b) => b.length - a.length)[0];
  if (longestToken && longestToken.toLowerCase() !== cleanTerm.toLowerCase()) {
    const tokenMatch = await tryFname(longestToken);
    if (tokenMatch) return tokenMatch;
  }

  return null;
}

async function hydrateExternalCandidatesFast(extracted, gameId, catalogStore) {
  const storeGameId = normalizeStoreGameId(gameId);
  const langIso = LANGUAGE_MAP[extracted.languageIso] ? extracted.languageIso : 'it';
  const searchNames = Array.from(
    new Set([extracted.canonicalEnglishName, extracted.printedName].map((s) => String(s || '').trim()).filter(Boolean))
  );
  const ocrName = searchNames[0] || '';

  const preCheck = catalogStore.querySlotsThreeLevels({
    gameId: storeGameId,
    setCode: extracted.setCode,
    collectorNumber: extracted.collectorNumber,
    totalY: extracted.printedTotalY,
    ocrName,
    passcode: extracted.passcode8Digit,
    hp: extracted.hpNumber
  });

  if (storeGameId !== 'riftbound' && preCheck.level === 1 && preCheck.slots.length > 0 && preCheck.slots[0].variants.length > 0) {
    if (conceptMatchesOcrName(preCheck.slots[0].concept, ...searchNames)) {
      if (String(preCheck.slots[0].setName || '').includes('(da confermare)')) {
        extracted.setNotInCatalog = true;
        extracted.printDoubt = true;
      } else {
        return;
      }
    } else {
      extracted.crossCheckMismatch = true;
      extracted.printDoubt = true;
    }
  }

  if (storeGameId === 'yugioh') {
    let ygoCard = null;
    let foundViaLocalized = false;
    if (extracted.passcode8Digit) {
      const byId = await fetchHttpsJsonCached(
        `https://db.ygoprodeck.com/api/v7/cardinfo.php?id=${encodeURIComponent(extracted.passcode8Digit)}`
      );
      if (byId?.data?.[0]) ygoCard = byId.data[0];
    }

    const englishQuery = String(extracted.canonicalEnglishName || '').trim();
    const printedQuery = String(extracted.printedName || '').trim();

    // a) englishName su cardinfo.php?fname=... (+ match parziale se virgole/apostrofi)
    if (!ygoCard && englishQuery) {
      ygoCard = await findYgoCardByName(englishQuery);
    }

    // b) cardName con cardinfo.php?language=it&fname=... (o lingua rilevata)
    if (!ygoCard && printedQuery) {
      const ygoLang = ['it', 'fr', 'de', 'pt'].includes(langIso) ? langIso : 'it';
      ygoCard = await findYgoCardByName(printedQuery, ygoLang);
      if (ygoCard) foundViaLocalized = true;
    }

    // c) cardName senza filtro lingua
    if (!ygoCard && printedQuery && printedQuery.toLowerCase() !== englishQuery.toLowerCase()) {
      ygoCard = await findYgoCardByName(printedQuery);
    }

    if (ygoCard) {
      if (!foundViaLocalized || !extracted.canonicalEnglishName) {
        extracted.canonicalEnglishName = ygoCard.name;
      }
      const imgSmall = ygoCard.card_images?.[0]?.image_url_small || '';
      const imgLarge = ygoCard.card_images?.[0]?.image_url || '';
      const mod = registry.getModule('yugioh');
      const baseCmPrice = Number(ygoCard.card_prices?.[0]?.cardmarket_price) || 0;

      let targetSets = Array.isArray(ygoCard.card_sets) ? ygoCard.card_sets : [];
      if (targetSets.length === 0) {
        const fallbackSet = extracted.setCode || 'YGO';
        const fallbackNum = extracted.collectorNumber || '000';
        targetSets = [{
          set_name: fallbackSet,
          set_code: `${fallbackSet}-${langIso.toUpperCase()}${fallbackNum}`,
          set_rarity: 'Common',
          set_price: String(baseCmPrice || 0)
        }];
      } else if (extracted.setCode) {
        const ocrNormalizedEn = extracted.fullPrintedCode
          ? extracted.fullPrintedCode.replace(/-(IT|DE|FR|ES|SP|PT|JP|AE|KR)/i, '-EN').toUpperCase()
          : '';
        const exactSetMatches = targetSets.filter((cs) => {
          const rawCsCode = String(cs.set_code || '').toUpperCase().trim();
          if (ocrNormalizedEn && rawCsCode === ocrNormalizedEn) return true;
          const p = mod.expansionPolicy.parseSetCode(cs.set_code || '');
          const numMatch =
            !extracted.collectorNumber ||
            String(p.collectorNumber).replace(/^0+/, '') === String(extracted.collectorNumber).replace(/^0+/, '');
          return p.setCode === extracted.setCode && numMatch;
        });

        if (exactSetMatches.length > 0) {
          targetSets = exactSetMatches;
        } else {
          const scored = scoreAndSortSetsByCodeSimilarity(
            targetSets,
            extracted.setCode,
            extracted.collectorNumber,
            (cs) => mod.expansionPolicy.parseSetCode(cs.set_code || '')
          );
          targetSets = scored.slice(0, 4).map((s) => s.item);
          extracted.printDoubt = true;
          extracted.setNotInCatalog = true;

          // NON sovrascrivere MAI il setCode fisico letto dall'OCR: registra uno slot provvisorio
          // con il codice fisico (es. L26D-ITX11) mantenendo nome e immagine esatti da YGOPRODeck.
          const physicalNum = extracted.collectorNumber || '000';
          const physicalCode =
            extracted.fullPrintedCode || `${extracted.setCode}-${langIso.toUpperCase()}${physicalNum}`;
          catalogStore.upsertCatalogChain({
            game: 'yugioh',
            name: extracted.printedName || ygoCard.name,
            englishName: (!foundViaLocalized ? ygoCard.name : extracted.canonicalEnglishName) || ygoCard.name,
            passcode: String(ygoCard.id || extracted.passcode8Digit || ''),
            expansion: `Set ${extracted.setCode} (da confermare)`,
            expansionCode: extracted.setCode,
            collectorNumber: physicalNum,
            code: physicalCode,
            rarity: 'Common',
            finish: inferFinishFromRarity('Common'),
            edition: extracted.edition || '1st Edition',
            cardType: ygoCard.type,
            attribute: ygoCard.attribute,
            level: ygoCard.level,
            atk: ygoCard.atk,
            def: ygoCard.def,
            archetype: ygoCard.archetype,
            imageUrl: imgSmall,
            imageUrlLarge: imgLarge,
            cmMin: baseCmPrice > 0 ? Number((baseCmPrice * 0.9).toFixed(2)) : 0,
            cmTrend: baseCmPrice,
            languageIso: langIso
          });
        }
      }

      for (const cs of targetSets.slice(0, 12)) {
        const parsedCs = mod.expansionPolicy.parseSetCode(cs.set_code || '');
        const localizedCode = `${parsedCs.setCode}-${langIso.toUpperCase()}${parsedCs.collectorNumber}`;
        const rarityStr = sanitizeYgoRarity(cs.set_rarity, 'Rare');
        const isCommonRarity = /^(common|short print|super short print)$/i.test(rarityStr);
        const setUsd = Number(cs.set_price) || 0;
        const eurEst = setUsd > 0 ? Number((setUsd * 0.92).toFixed(2)) : (isCommonRarity ? baseCmPrice : 0);

        catalogStore.upsertCatalogChain({
          game: 'yugioh',
          name: extracted.printedName || ygoCard.name,
          englishName: (!foundViaLocalized ? ygoCard.name : extracted.canonicalEnglishName) || ygoCard.name,
          passcode: String(ygoCard.id || extracted.passcode8Digit || ''),
          expansion: cs.set_name,
          expansionCode: parsedCs.setCode,
          collectorNumber: parsedCs.collectorNumber,
          code: localizedCode,
          rarity: rarityStr,
          finish: inferFinishFromRarity(rarityStr),
          edition: extracted.edition || '1st Edition',
          cardType: ygoCard.type,
          attribute: ygoCard.attribute,
          level: ygoCard.level,
          atk: ygoCard.atk,
          def: ygoCard.def,
          archetype: ygoCard.archetype,
          imageUrl: imgSmall,
          imageUrlLarge: imgLarge,
          cmMin: eurEst > 0 ? Number((eurEst * 0.9).toFixed(2)) : 0,
          cmTrend: eurEst,
          languageIso: langIso
        });
      }
      catalogStore.save();
    }
  } else if (storeGameId === 'mtg') {
    let scryfallPrints = [];
    let exactCard = null;
    let matchedBy = null;
    const scryLangMap = { it: 'it', en: 'en', ja: 'ja', de: 'de', fr: 'fr', es: 'es', pt: 'pt', ko: 'ko' };
    const scryLang = scryLangMap[langIso] || 'en';

    // Priorità 1 — Codice (setCode + collectorNumber)
    if (extracted.setCode && (extracted.collectorNumber || extracted.rawCollectorNumber)) {
      const setLower = extracted.setCode.toLowerCase();
      const normInfo = normalizeMtgCollectorNumber(extracted.rawCollectorNumber || extracted.collectorNumber);
      const normNum = normInfo.normalized || String(extracted.collectorNumber || '').trim();
      const rawNum = normInfo.raw || normNum;

      let cardObj = await fetchScryfallJson(
        `https://api.scryfall.com/cards/${encodeURIComponent(setLower)}/${encodeURIComponent(normNum)}`
      );
      if ((!cardObj || cardObj.object !== 'card') && rawNum && rawNum !== normNum) {
        cardObj = await fetchScryfallJson(
          `https://api.scryfall.com/cards/${encodeURIComponent(setLower)}/${encodeURIComponent(rawNum)}`
        );
      }

      if (cardObj && cardObj.object === 'card') {
        const shouldCheckName = Boolean(ocrName) && extracted.collectorConfidence !== 'high';
        const nameMatches =
          !shouldCheckName ||
          namesMatchFuzzy(ocrName, cardObj.name) ||
          namesMatchFuzzy(ocrName, cardObj.printed_name);
        if (nameMatches) {
          exactCard = cardObj;
          matchedBy = 'code';
          scryfallPrints = [cardObj];
        } else {
          extracted.crossCheckMismatch = true;
          extracted.printDoubt = true;
        }
      } else {
        extracted.printDoubt = true;
      }
    }

    // Priorità 2 — Fallback Nome (+ set opzionale)
    if (scryfallPrints.length === 0 && (ocrName || extracted.printedName)) {
      const queryNames = Array.from(
        new Set([extracted.canonicalEnglishName, extracted.printedName, ocrName].map((s) => String(s || '').trim()).filter(Boolean))
      );
      let searchRes = null;

      for (const qName of queryNames) {
        if (extracted.setCode && !extracted.crossCheckMismatch) {
          const qWithSet = `!"${qName}" set:${extracted.setCode.toLowerCase()}`;
          searchRes = await fetchScryfallJson(
            `https://api.scryfall.com/cards/search?q=${encodeURIComponent(qWithSet)}&unique=prints`
          );
        }
        if (!Array.isArray(searchRes?.data) || searchRes.data.length === 0) {
          const qExact = `!"${qName}"`;
          searchRes = await fetchScryfallJson(
            `https://api.scryfall.com/cards/search?q=${encodeURIComponent(qExact)}&unique=prints`
          );
        }
        if ((!Array.isArray(searchRes?.data) || searchRes.data.length === 0) && scryLang !== 'en') {
          const qLocal = `lang:${scryLang} "${qName}"`;
          searchRes = await fetchScryfallJson(
            `https://api.scryfall.com/cards/search?q=${encodeURIComponent(qLocal)}&unique=prints&include_multilingual=true`
          );
        }
        if (Array.isArray(searchRes?.data) && searchRes.data.length > 0) {
          scryfallPrints = searchRes.data;
          matchedBy = 'name';
          break;
        }
      }

      if (scryfallPrints.length === 0) {
        const fuzzyTarget = queryNames[0];
        if (fuzzyTarget) {
          const fuzzyCard = await fetchScryfallJson(
            `https://api.scryfall.com/cards/named?fuzzy=${encodeURIComponent(fuzzyTarget)}`
          );
          if (fuzzyCard && fuzzyCard.object === 'card') {
            scryfallPrints = [fuzzyCard];
            matchedBy = 'name';
          }
        }
      }

      if (extracted.setCode && scryfallPrints.length > 1) {
        scryfallPrints = scoreAndSortSetsByCodeSimilarity(
          scryfallPrints,
          extracted.setCode,
          extracted.collectorNumber,
          (sc) => ({ setCode: (sc.set || '').toUpperCase(), collectorNumber: String(sc.collector_number || '') })
        ).map((s) => s.item);
      }
    }

    // Recupera tutte le stampe della carta in quel set tramite oracle_id (max 1 chiamata con cache in memoria)
    const anchorCard = exactCard || scryfallPrints[0] || null;
    if (anchorCard && anchorCard.oracle_id) {
      const targetSet = String(exactCard?.set || anchorCard.set || extracted.setCode || '').toLowerCase();
      if (targetSet) {
        const setPrintsRes = await fetchScryfallJson(
          `https://api.scryfall.com/cards/search?q=${encodeURIComponent(`oracleid:${anchorCard.oracle_id} set:${targetSet}`)}&unique=prints`
        );
        if (Array.isArray(setPrintsRes?.data) && setPrintsRes.data.length > 0) {
          const seenIds = new Set();
          const ordered = [];
          if (exactCard) {
            ordered.push(exactCard);
            seenIds.add(exactCard.id);
          }
          for (const p of setPrintsRes.data) {
            if (!seenIds.has(p.id)) {
              seenIds.add(p.id);
              ordered.push(p);
            }
          }
          scryfallPrints = ordered;
        }
      }
    }

    if (scryfallPrints.length > 0) {
      extracted.mtgMatchedBy = matchedBy || 'name';
      extracted.mtgPrintVariants = scryfallPrints.map((sc) => {
        const imgs = extractScryfallImages(sc);
        const finishes = Array.isArray(sc.finishes) && sc.finishes.length > 0 ? sc.finishes : ['nonfoil', 'foil'];
        const treatment = deriveMtgTreatment(sc);
        return {
          scryfallId: sc.id,
          setCode: String(sc.set || '').toUpperCase(),
          setName: sc.set_name || String(sc.set || '').toUpperCase(),
          collectorNumber: String(sc.collector_number || ''),
          rarity: String(sc.rarity || 'rare'),
          finishes,
          treatmentLabel: treatment.treatmentLabel,
          artVariant: treatment.artVariant,
          frameEffects: treatment.frameEffects,
          promoTypes: treatment.promoTypes,
          imageUrl: imgs.imageUrl,
          imageUrlLarge: imgs.imageUrlLarge,
          eurPrice: sc.prices?.eur ? Number(sc.prices.eur) : null,
          eurFoilPrice: sc.prices?.eur_foil ? Number(sc.prices.eur_foil) : null,
          eurEtchedPrice: sc.prices?.eur_etched ? Number(sc.prices.eur_etched) : null
        };
      });

      const primaryFinishes = extracted.mtgPrintVariants[0].finishes || [];
      if (
        (extracted.bottomSymbol === 'star' && primaryFinishes.includes('foil')) ||
        (primaryFinishes.length === 1 && primaryFinishes[0] === 'foil')
      ) {
        extracted.mtgSuggestedFinish = 'foil';
      } else if (primaryFinishes.length === 1 && primaryFinishes[0] === 'etched') {
        extracted.mtgSuggestedFinish = 'etched';
      } else if (primaryFinishes.includes('nonfoil')) {
        extracted.mtgSuggestedFinish = 'nonfoil';
      } else {
        extracted.mtgSuggestedFinish = primaryFinishes[0] || 'nonfoil';
      }

      // Allinea setCode/collectorNumber estratti al match esatto se trovato per codice
      if (exactCard) {
        extracted.setCode = String(exactCard.set || '').toUpperCase();
        extracted.collectorNumber = String(exactCard.collector_number || '').toUpperCase();
      }
    }

    for (const sc of scryfallPrints.slice(0, 8)) {
      const imgs = extractScryfallImages(sc);
      const finishes = Array.isArray(sc.finishes) && sc.finishes.length > 0 ? sc.finishes : ['nonfoil', 'foil'];
      const treatment = deriveMtgTreatment(sc);
      const rarityBase = `${(sc.rarity || 'rare').charAt(0).toUpperCase() + (sc.rarity || 'rare').slice(1)}`;
      for (const fin of finishes) {
        const finishLabel = formatMtgFinishLabel(fin);
        const scryPrice = extractScryfallPriceByFinish(sc, fin);
        const mechanics = extractScryfallMechanics(sc);
        catalogStore.upsertCatalogChain({
          game: 'mtg',
          name: extracted.printedName || sc.printed_name || sc.name,
          englishName: sc.name,
          expansion: sc.set_name,
          expansionCode: (sc.set || '').toUpperCase(),
          printedTotal: sc.card_count || extracted.printedTotalY || null,
          collectorNumber: String(sc.collector_number || '').toUpperCase(),
          code: `${(sc.set || '').toUpperCase()} ${sc.collector_number || ''}`.trim(),
          rarity: rarityBase,
          finish: finishLabel,
          edition: 'Standard',
          artVariant: treatment.artVariant,
          scryfallId: sc.id,
          cardType: sc.type_line || '',
          mechanics,
          imageUrl: imgs.imageUrl,
          imageUrlLarge: imgs.imageUrlLarge,
          cmMin: scryPrice.unitPrice,
          cmTrend: scryPrice.unitPrice,
          marketAvgEur: scryPrice.unitPrice,
          cmIsEstimate: scryPrice.isEstimate,
          priceSource: scryPrice.isEstimate ? 'scryfall_usd_est' : 'scryfall_eur',
          finishFallback: scryPrice.finishFallback,
          pricingVersion: 5,
          languageIso: langIso
        });
      }
    }
    catalogStore.save();
  } else if (storeGameId === 'riftbound') {
    const catalog = await riftboundDotggService.getCatalog();
    const lookup = riftboundDotggService.lookupRiftboundCatalog({
      setCode: extracted.setCode || '',
      collectorNumber: extracted.collectorNumber || extracted.rawCollectorNumber || '',
      name: extracted.printedName || '',
      englishName: extracted.canonicalEnglishName || '',
      collectorConfidence: extracted.collectorConfidence || 'medium',
      catalog
    });

    if (lookup.crossCheckMismatch) {
      extracted.crossCheckMismatch = true;
      extracted.printDoubt = true;
    }

    const rbCards = Array.isArray(lookup.cards) ? lookup.cards : [];
    if (rbCards.length > 0) {
      const isAltArtBaseFallback = Boolean(lookup.altArtBaseFallback && extracted.isAltArt);
      const isOvernumberedFromNumber = Boolean(
        extracted.numericCollectorNumber &&
        extracted.setTotal &&
        extracted.setTotal > 0 &&
        extracted.numericCollectorNumber > extracted.setTotal
      );
      const preservedAltCollector = extracted.collectorNumber
        ? (extracted.setTotal
          ? `${String(extracted.collectorNumber).toLowerCase()}/${extracted.setTotal}`
          : String(extracted.collectorNumber).toLowerCase())
        : '';

      extracted.riftboundMatchedBy = lookup.matchedBy || 'name';
      extracted.riftboundAltArtBaseFallback = isAltArtBaseFallback;
      extracted.riftboundPrintVariants = rbCards.map((c, idx) => {
        const idParts = String(c.id || '').split('-');
        const cSetCode = String(idParts[0] || '').toUpperCase();
        let cColNum = String(idParts.slice(1).join('-') || '').toUpperCase();
        let cCode = c.id;
        let cRarity = riftboundDotggService.normalizeRiftboundRarity(c.rarity) || 'Common';

        const isPrimaryExact = Boolean(lookup.exactCard && c.id === lookup.exactCard.id) || idx === 0;
        if (isAltArtBaseFallback && isPrimaryExact) {
          cRarity = 'Alternate Art';
          if (preservedAltCollector) cColNum = preservedAltCollector;
          if (cSetCode && extracted.collectorNumber) cCode = `${cSetCode}-${extracted.collectorNumber}`;
        } else if (extracted.isAltArt && lookup.exactCard && c.id === lookup.exactCard.id) {
          cRarity = 'Alternate Art';
        } else if (isOvernumberedFromNumber && isPrimaryExact && cRarity !== 'Alternate Art') {
          cRarity = 'Overnumbered';
        }

        const effectiveCard = { ...c, rarity: cRarity };
        const finishes = riftboundDotggService.deriveRiftboundFinishes(effectiveCard);
        const treatment = (isAltArtBaseFallback && isPrimaryExact) || cRarity === 'Alternate Art'
          ? { treatmentLabel: 'Alternate Art', artVariant: 'alternate_art' }
          : (cRarity === 'Overnumbered'
            ? { treatmentLabel: 'Overnumbered', artVariant: 'overnumbered' }
            : riftboundDotggService.deriveRiftboundTreatment(effectiveCard, cColNum));
        const normP = riftboundDotggService.extractRiftboundPriceByFinish(effectiveCard, 'Normale');
        const foilP = riftboundDotggService.extractRiftboundPriceByFinish(effectiveCard, 'Foil');
        const imgHttps = ensureHttpsUrl(c.imageUrl);
        return {
          dotggId: c.id,
          code: cCode,
          setCode: cSetCode,
          setName: c.setName || cSetCode,
          collectorNumber: cColNum,
          name: c.name,
          rarity: cRarity,
          domains: Array.isArray(c.domains) ? c.domains : [],
          cardType: Array.isArray(c.type) ? c.type : [],
          supertype: c.supertype || '',
          finishes,
          treatmentLabel: treatment.treatmentLabel,
          artVariant: treatment.artVariant,
          imageUrl: imgHttps,
          imageUrlLarge: imgHttps,
          cmPrice: Number(c.cmPrice || 0),
          cmFoilPrice: Number(c.cmFoilPrice || 0),
          eurPrice: normP.eurPrice > 0 ? normP.eurPrice : null,
          eurFoilPrice: foilP.eurPrice > 0 ? foilP.eurPrice : null,
          isEstimate: Boolean(normP.isEstimate || foilP.isEstimate),
          banned: Boolean(c.banned)
        };
      });

      const primaryPv = extracted.riftboundPrintVariants[0];
      const primaryFinishes = primaryPv.finishes || ['Normale'];
      if (
        riftboundDotggService.isRiftboundHigherRarity(primaryPv.rarity) ||
        extracted.bottomSymbol === 'star' ||
        (primaryFinishes.length === 1 && primaryFinishes[0] === 'Foil')
      ) {
        extracted.riftboundSuggestedFinish = 'Foil';
      } else {
        extracted.riftboundSuggestedFinish = 'Normale';
      }

      if (lookup.exactCard) {
        const exParts = String(lookup.exactCard.id || '').split('-');
        if (exParts[0]) extracted.setCode = exParts[0].toUpperCase();
        if (!isAltArtBaseFallback && exParts.length > 1) {
          extracted.collectorNumber = exParts.slice(1).join('-').toUpperCase();
        } else if (isAltArtBaseFallback && preservedAltCollector) {
          extracted.collectorNumber = preservedAltCollector;
        }
        if (lookup.exactCard.name) extracted.canonicalEnglishName = lookup.exactCard.name;
      }

      for (const pv of extracted.riftboundPrintVariants.slice(0, 8)) {
        for (const fin of pv.finishes) {
          const rbPrice = riftboundDotggService.extractRiftboundPriceByFinish(
            { cmPrice: pv.cmPrice, cmFoilPrice: pv.cmFoilPrice },
            fin
          );
          const unitP = rbPrice.unitPrice > 0 ? rbPrice.unitPrice : (fin === 'Foil' ? (pv.eurFoilPrice || 0) : (pv.eurPrice || 0));
          const isEst = rbPrice.unitPrice > 0 ? rbPrice.isEstimate : pv.isEstimate;
          catalogStore.upsertCatalogChain({
            game: 'riftbound',
            name: extracted.printedName || pv.name,
            englishName: pv.name,
            expansion: pv.setName || pv.setCode,
            expansionCode: pv.setCode,
            collectorNumber: pv.collectorNumber,
            code: pv.code,
            rarity: pv.rarity || 'Common',
            finish: fin,
            edition: 'Standard',
            artVariant: pv.artVariant,
            dotggId: pv.dotggId,
            cardType: Array.isArray(pv.cardType) ? pv.cardType.join(' ') : String(pv.cardType || ''),
            attribute: Array.isArray(pv.domains) ? pv.domains.join(', ') : '',
            imageUrl: pv.imageUrl,
            imageUrlLarge: pv.imageUrlLarge,
            cmMin: unitP,
            cmTrend: unitP,
            marketAvgEur: unitP,
            cmIsEstimate: Boolean(isEst),
            priceSource: isEst ? 'dotgg_usd_est' : 'dotgg_cm',
            pricingVersion: 5,
            languageIso: langIso
          });
        }
      }
      catalogStore.save();
    }
  } else if (storeGameId === 'pokemon') {
    const qName = (ocrName || '').replace(/\s+(ex|EX|GX|V|VMAX|VSTAR)$/i, '').trim();
    if (qName) {
      let list = await fetchHttpsJsonCached(`https://api.tcgdex.net/v2/en/cards?name=${encodeURIComponent(qName)}`);
      if (Array.isArray(list) && list.length > 0) {
        if (extracted.collectorNumber) {
          const cleanX = String(extracted.collectorNumber).replace(/^0+(\d)/, '$1');
          const byNum = list.filter((c) => String(c.localId || '').replace(/^0+(\d)/, '$1') === cleanX);
          if (byNum.length > 0) list = byNum;
        }
        let details = (
          await Promise.all(
            list.slice(0, 8).map((item) =>
              fetchHttpsJsonCached(`https://api.tcgdex.net/v2/en/cards/${encodeURIComponent(item.id)}`)
            )
          )
        ).filter(Boolean);

        if (extracted.setCode && details.length > 1) {
          details = scoreAndSortSetsByCodeSimilarity(
            details,
            extracted.setCode,
            extracted.collectorNumber,
            (d) => ({ setCode: (d.set?.id || '').toUpperCase(), collectorNumber: String(d.localId || '') })
          ).map((s) => s.item);
        }

        for (const detail of details.slice(0, 5)) {
          const setTotal = detail.set?.cardCount?.official || null;
          const imgBase = detail.image || '';
          const cm = detail.pricing?.cardmarket || {};
          const variantsMap = detail.variants || { normal: true, holo: true, reverse: true };
          const finishes = [];
          if (variantsMap.normal) finishes.push('Normale');
          if (variantsMap.holo) finishes.push('Holo (Illustrazione)');
          if (variantsMap.reverse) finishes.push('Reverse Holo');
          if (finishes.length === 0) finishes.push('Standard');

          for (const fin of finishes) {
            const baseTrend = Number(cm.trend || cm.avg7 || 0);
            catalogStore.upsertCatalogChain({
              game: 'pokemon',
              name: extracted.printedName || detail.name,
              englishName: detail.name,
              hp: detail.hp ? Number(detail.hp) : undefined,
              expansion: detail.set?.name || '',
              expansionCode: (detail.set?.id || extracted.setCode || 'PKM').toUpperCase(),
              printedTotal: setTotal,
              collectorNumber: String(detail.localId || '').toUpperCase(),
              code: `${(detail.set?.id || '').toUpperCase()} ${detail.localId || ''}/${setTotal || '?'}`.trim(),
              rarity: `${detail.rarity || 'Rare'} • ${fin}`,
              finish: fin,
              edition: 'Unlimited',
              cardType: detail.category || 'Pokémon',
              imageUrl: imgBase ? `${imgBase}/low.webp` : '',
              imageUrlLarge: imgBase ? `${imgBase}/high.webp` : '',
              cmMin: baseTrend > 0 ? Number((baseTrend * 0.88).toFixed(2)) : 0,
              cmTrend: Number(baseTrend.toFixed(2)),
              languageIso: langIso
            });
          }
        }
        catalogStore.save();
      }
    }
  }
}

async function resolveCandidatesAndConfidenceBand({
  extracted,
  roiSignature,
  activeGameId = 'yugioh',
  catalogStore,
  helpers
}) {
  const storeGameId = normalizeStoreGameId(activeGameId);
  const langIso = LANGUAGE_MAP[extracted.languageIso] ? extracted.languageIso : 'it';
  const langMeta = LANGUAGE_MAP[langIso];
  const searchNames = Array.from(
    new Set([extracted.canonicalEnglishName, extracted.printedName].map((s) => String(s || '').trim()).filter(Boolean))
  );
  const ocrName = searchNames[0] || '';

  await hydrateExternalCandidatesFast(extracted, storeGameId, catalogStore);

  const refreshedNames = Array.from(
    new Set([extracted.canonicalEnglishName, extracted.printedName].map((s) => String(s || '').trim()).filter(Boolean))
  );

  let dbQuery = catalogStore.querySlotsThreeLevels({
    gameId: storeGameId,
    setCode: extracted.setCode,
    collectorNumber: extracted.collectorNumber,
    totalY: extracted.printedTotalY,
    ocrName: refreshedNames[0] || ocrName,
    passcode: extracted.passcode8Digit,
    hp: extracted.hpNumber
  });

  // Controllo incrociato Nome <-> Codice Set: se il setCode non trova nulla o appartiene a una carta diversa, cerca per nome
  if (refreshedNames.length > 0) {
    const matchingSlots = dbQuery.slots.filter((s) => conceptMatchesOcrName(s.concept, ...refreshedNames));
    if (matchingSlots.length > 0) {
      dbQuery.slots = matchingSlots;
    } else {
      if (dbQuery.slots.length > 0 || extracted.setCode) {
        extracted.crossCheckMismatch = true;
        extracted.printDoubt = true;
      }
      for (const candidateName of refreshedNames) {
        const byNameQuery = catalogStore.querySlotsThreeLevels({
          gameId: storeGameId,
          setCode: null,
          collectorNumber: null,
          totalY: extracted.printedTotalY,
          ocrName: candidateName,
          passcode: extracted.passcode8Digit,
          hp: extracted.hpNumber
        });
        const nameMatches = byNameQuery.slots.filter((s) => conceptMatchesOcrName(s.concept, ...refreshedNames));
        if (nameMatches.length > 0 || byNameQuery.slots.length > 0) {
          dbQuery = {
            ...byNameQuery,
            slots: nameMatches.length > 0 ? nameMatches : byNameQuery.slots
          };
          break;
        }
      }
    }
  }

  // Se il setCode fisico non era presente nel catalogo esterno, mantieni lo slot fisico al primo posto
  // ma aggiungi anche le stampe note per passcode/nome nei candidates.
  if (extracted.setNotInCatalog && dbQuery.slots.length > 0) {
    const knownQuery = catalogStore.querySlotsThreeLevels({
      gameId: storeGameId,
      setCode: null,
      collectorNumber: null,
      totalY: extracted.printedTotalY,
      ocrName: refreshedNames[0] || ocrName,
      passcode: extracted.passcode8Digit,
      hp: extracted.hpNumber
    });
    const seenIds = new Set(dbQuery.slots.map((s) => s.slotId));
    const extraKnown = (knownQuery.slots || [])
      .filter((s) => !seenIds.has(s.slotId) && conceptMatchesOcrName(s.concept, ...refreshedNames))
      .slice(0, 4);
    if (extraKnown.length > 0) {
      dbQuery.slots = [...dbQuery.slots, ...extraKnown];
    }
  }

  // Ordina gli slot per prefisso set / distanza di Levenshtein minima rispetto al setCode letto
  if (dbQuery.slots.length > 1 && extracted.setCode && !extracted.setNotInCatalog) {
    dbQuery.slots = scoreAndSortSetsByCodeSimilarity(
      dbQuery.slots,
      extracted.setCode,
      extracted.collectorNumber,
      (s) => ({ setCode: s.setCode, collectorNumber: s.collectorNumber })
    ).map((s) => s.item);
  }

  if (dbQuery.slots.length === 0) {
    const label = extracted.printedName || extracted.setCode || 'Sconosciuta';
    const detailMsg = `Nessuna corrispondenza trovata in catalogo/API per gameId="${storeGameId}", cardName="${extracted.printedName || ''}", setCode="${extracted.setCode || ''}", collectorNumber="${extracted.collectorNumber || ''}".`;
    return {
      ok: false,
      errorCode: 'CARD_NOT_FOUND',
      message: `Carta "${label}" non trovata nel catalogo.`,
      detail: detailMsg,
      confidenceBand: 'C',
      confidence: 'low',
      bandReason: `Carta "${label}" non trovata nel catalogo — seleziona manualmente.`,
      preselectedVariantId: null,
      roiSignature,
      language: langMeta.label,
      languageFlag: langMeta.flag,
      candidates: [],
      confirmationReport: {
        cardIdentity: {
          name: extracted.printedName || extracted.canonicalEnglishName || '',
          canonicalName: extracted.canonicalEnglishName || '',
          confidencePct: Math.round((extracted.nameConfidence || 0.45) * 100),
          confidenceState: 'low',
          passcode8Digit: extracted.passcode8Digit || null,
          hpNumber: extracted.hpNumber || null
        },
        degradationLevel: 3,
        degradationLabel: 'Livello 3 • Carta non trovata nel catalogo',
        matchedZones: extracted.matchedZones || {},
        modelUsed: extracted.modelUsed || GEMINI_MODEL,
        slotCandidates: [],
        preselectedSlotId: null,
        preselectedVariantId: null,
        edition: extracted.edition || '1st Edition',
        language: langMeta.label,
        languageIso: langIso
      }
    };
  }

  const degradationLevel = dbQuery.level;
  const levelLabels = {
    1: 'Livello 1 • Slot Esatto (Set + Numero)',
    2: 'Livello 2 • Filtro Frazione X/Y',
    3: 'Livello 3 • Scelta Set da Nome'
  };

  const hasPrintDoubt = Boolean(
    extracted.crossCheckMismatch ||
    extracted.printDoubt ||
    extracted.confidence === 'low' ||
    (degradationLevel > 1 && dbQuery.slots.length > 1)
  );
  const slotLimit = hasPrintDoubt ? 3 : 8;

  const slotCandidates = dbQuery.slots.slice(0, slotLimit).map((slotEntry) => {
    const guessLower = String(extracted.observedFinish || '').toLowerCase();
    const sortedVars = [...slotEntry.variants].sort((a, b) => {
      if (a.ownedInArchive !== b.ownedInArchive) return a.ownedInArchive ? -1 : 1;
      const aHit = guessLower && a.rarity.toLowerCase().includes(guessLower) ? 1 : 0;
      const bHit = guessLower && b.rarity.toLowerCase().includes(guessLower) ? 1 : 0;
      return bHit - aHit;
    });

    const enrichedVars = sortedVars.map((v) => ({
      ...v,
      name: slotEntry.concept.localizedNames?.[langIso] || extracted.printedName || slotEntry.concept.canonicalName,
      englishName: slotEntry.concept.canonicalName,
      expansion: slotEntry.setName,
      setCode: slotEntry.setCode,
      collectorNumber: slotEntry.collectorNumber,
      imageUrl: slotEntry.concept.imageUrl,
      imageUrlLarge: slotEntry.concept.imageUrlLarge,
      language: langMeta.label,
      languageFlag: langMeta.flag
    }));

    return {
      slotId: slotEntry.slotId,
      setCode: slotEntry.setCode,
      setName: slotEntry.setName,
      collectorNumber: slotEntry.collectorNumber,
      printedTotal: slotEntry.printedTotal,
      chipLabel: `${slotEntry.setCode} #${slotEntry.collectorNumber}`,
      variants: enrichedVars
    };
  });

  const primarySlot = slotCandidates[0];
  const primaryVariants = primarySlot.variants;

  if (storeGameId !== 'mtg' && storeGameId !== 'riftbound') {
    scheduleAsyncCardTraderEnrichment(primaryVariants, langMeta.label, catalogStore, helpers);
  }

  let printVariants = [];
  if (storeGameId === 'mtg' && Array.isArray(extracted.mtgPrintVariants) && extracted.mtgPrintVariants.length > 0) {
    printVariants = extracted.mtgPrintVariants;
  } else if (storeGameId === 'riftbound' && Array.isArray(extracted.riftboundPrintVariants) && extracted.riftboundPrintVariants.length > 0) {
    printVariants = extracted.riftboundPrintVariants;
  } else if (typeof helpers?.listCardTraderPrintVariants === 'function') {
    try {
      printVariants = await helpers.listCardTraderPrintVariants({
        gameId: storeGameId,
        setCode: primarySlot?.setCode || extracted.setCode || '',
        code: primaryVariants[0]?.printedCode || extracted.fullPrintedCode || '',
        expansion: primarySlot?.setName || '',
        baseNumber: primarySlot?.collectorNumber || extracted.collectorNumber || ''
      });
      if (!Array.isArray(printVariants)) printVariants = [];
    } catch (_) {
      printVariants = [];
    }
  }

  let confidenceBand = 'C';
  let bandReason = '';
  let preselectedVariantId = primaryVariants[0]?.variantId || null;

  const hasExactSetMatch = Boolean(
    extracted.setCode &&
    dbQuery.slots.some((s) => String(s.setCode || '').toUpperCase() === extracted.setCode)
  );
  const setMismatchResolvedByName = Boolean(
    dbQuery.slots.length > 0 &&
    extracted.setCode &&
    !hasExactSetMatch
  );

  if (extracted.setNotInCatalog) {
    confidenceBand = 'B';
    bandReason = `Codice set "${extracted.fullPrintedCode || extracted.setCode}" non ancora in catalogo — mantenuto codice fisico (conferma manuale).`;
  } else if (
    !hasPrintDoubt &&
    degradationLevel === 1 &&
    slotCandidates.length === 1 &&
    primaryVariants.length === 1 &&
    extracted.nameConfidence >= 0.78
  ) {
    confidenceBand = 'A';
    bandReason = 'Livello 1 • Slot e variante univoci nel DB.';
  } else if (!hasPrintDoubt && degradationLevel === 1 && primarySlot) {
    const roiMatch = catalogStore.findRoiMatchedVariant(primarySlot.slotId, roiSignature, storeGameId);
    const archivedVar = primaryVariants.find((v) => v.ownedInArchive);
    if (roiMatch) {
      confidenceBand = 'B';
      preselectedVariantId = roiMatch.variantId;
      bandReason = 'Livello 1 • Match ROI Archivio pre-selezionato.';
    } else if (archivedVar) {
      confidenceBand = 'B';
      preselectedVariantId = archivedVar.variantId;
      bandReason = 'Livello 1 • Variante già in archivio pre-selezionata.';
    } else {
      confidenceBand = 'C';
      bandReason = `${levelLabels[degradationLevel]} — scegli la finitura fisica.`;
    }
  } else if (setMismatchResolvedByName || (dbQuery.slots.length > 0 && (extracted.crossCheckMismatch || extracted.printDoubt))) {
    confidenceBand = 'B';
    bandReason = 'Carta trovata per nome, codice set non coincidente — stampe ordinate per somiglianza con il setCode letto.';
  } else {
    confidenceBand = 'C';
    bandReason = `${levelLabels[degradationLevel]} — verifica la stampa.`;
  }

  let needsReview = confidenceBand !== 'A';
  let reviewReason = null;
  let suggestedArtVariant = null;
  const suggestedFinish = storeGameId === 'mtg'
    ? (extracted.mtgSuggestedFinish || 'nonfoil')
    : (storeGameId === 'riftbound' ? (extracted.riftboundSuggestedFinish || 'Normale') : null);

  if (storeGameId === 'mtg' && printVariants.length > 0) {
    const matchedBy = extracted.mtgMatchedBy || 'name';
    const primaryPrint = printVariants[0];
    const finishes = Array.isArray(primaryPrint.finishes) ? primaryPrint.finishes : [];
    const targetFinishLabel = formatMtgFinishLabel(suggestedFinish);
    const matchingVar = primaryVariants.find((v) => String(v.finish || '').toLowerCase() === targetFinishLabel.toLowerCase());
    if (matchingVar) {
      preselectedVariantId = matchingVar.variantId;
    }

    if (matchedBy === 'code' && printVariants.length === 1 && finishes.length === 1) {
      confidenceBand = 'A';
      needsReview = false;
      reviewReason = null;
      bandReason = 'MTG • Stampa e finish univoci confermati da codice set + numero.';
    } else if (printVariants.length === 1 && finishes.length > 1) {
      confidenceBand = 'B';
      needsReview = true;
      reviewReason = 'mtg_finish_selection';
      bandReason = 'MTG • Mono-stampa nel set con più finiture disponibili — conferma il finish.';
    } else {
      confidenceBand = 'B';
      needsReview = true;
      reviewReason = matchedBy === 'code' ? 'mtg_multiple_printings' : 'mtg_code_uncertain';
      bandReason = matchedBy === 'code'
        ? 'MTG • Più stampe/trattamenti trovati nel set — conferma versione e finish.'
        : 'MTG • Identificazione per nome o codice incerto — verifica stampa, trattamento e finish.';
    }
  } else if (storeGameId === 'riftbound' && printVariants.length > 0) {
    const matchedBy = extracted.riftboundMatchedBy || 'name';
    const primaryPrint = printVariants[0];
    const finishes = Array.isArray(primaryPrint.finishes) ? primaryPrint.finishes : [];
    const primaryRarity = riftboundDotggService.normalizeRiftboundRarity(primaryPrint.rarity);
    const isHigherRarity = riftboundDotggService.isRiftboundHigherRarity(primaryRarity);
    const matchingVar = primaryVariants.find(
      (v) => String(v.finish || '').toLowerCase() === String(suggestedFinish || '').toLowerCase()
    );
    if (matchingVar) {
      preselectedVariantId = matchingVar.variantId;
    }

    if (extracted.riftboundAltArtBaseFallback) {
      confidenceBand = 'B';
      needsReview = true;
      reviewReason = 'riftbound_multiple_printings';
      suggestedArtVariant = 'alternate_art';
      bandReason = 'Riftbound • Alternate Art (suffisso a) rilevata: record base agganciato per prezzo/metadati — conferma.';
    } else if (
      matchedBy === 'code' &&
      printVariants.length === 1 &&
      (finishes.length === 1 || isHigherRarity) &&
      extracted.collectorConfidence !== 'low'
    ) {
      confidenceBand = 'A';
      needsReview = false;
      reviewReason = null;
      bandReason = isHigherRarity
        ? 'Riftbound • Stampa e finish Foil univoci confermati da codice set + numero.'
        : 'Riftbound • Stampa e finish univoci confermati da codice set + numero.';
    } else if (!isHigherRarity && printVariants.length === 1 && finishes.length > 1) {
      confidenceBand = 'B';
      needsReview = true;
      reviewReason = 'riftbound_finish_selection';
      bandReason = 'Riftbound • Mono-stampa nel set con più finiture disponibili — conferma il finish.';
    } else {
      confidenceBand = 'B';
      needsReview = true;
      reviewReason = matchedBy === 'code' ? 'riftbound_multiple_printings' : 'riftbound_code_uncertain';
      bandReason = matchedBy === 'code'
        ? 'Riftbound • Più varianti/stampe trovate — conferma versione e finish.'
        : 'Riftbound • Identificazione per nome o codice incerto — verifica stampa e finish.';
    }
  } else if (printVariants.length > 0) {
    const selectedVar = primaryVariants.find((v) => v.variantId === preselectedVariantId) || primaryVariants[0];
    const targetRarityStr = selectedVar?.rarity || extracted.observedFinish || '';
    const canonFn = typeof helpers?.canonicalizeYgoRarity === 'function'
      ? helpers.canonicalizeYgoRarity
      : (s) => String(s || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
    const targetCanon = canonFn(targetRarityStr);
    const matchingRarityPrints = targetCanon
      ? printVariants.filter((p) => p.canonicalRarity === targetCanon)
      : printVariants;

    const distinctArts = new Set(matchingRarityPrints.map((p) => p.artVariant));
    if (distinctArts.size >= 2) {
      confidenceBand = 'B';
      needsReview = true;
      reviewReason = 'multiple_art_variants';
      suggestedArtVariant = extracted.looksExtendedArt === true ? 'extended' : 'standard';
      bandReason = 'Più versioni artwork disponibili (Standard / Extended Art) — conferma la stampa.';
    } else if (matchingRarityPrints.length === 1 && typeof extracted.looksExtendedArt === 'boolean') {
      const onlyArt = matchingRarityPrints[0].artVariant;
      if ((extracted.looksExtendedArt === true && onlyArt === 'standard') ||
          (extracted.looksExtendedArt === false && onlyArt === 'extended')) {
        confidenceBand = 'B';
        needsReview = true;
        reviewReason = 'art_variant_mismatch';
        suggestedArtVariant = onlyArt;
        bandReason = `Artwork rilevato (${extracted.looksExtendedArt ? 'Extended' : 'Standard'}) diverso dall'unica stampa della rarità (${onlyArt}).`;
      }
    }
  }

  const resolvedConfidence = confidenceBand === 'A'
    ? 'high'
    : confidenceBand === 'B'
      ? (extracted.confidence === 'low' ? 'low' : 'medium')
      : hasPrintDoubt
        ? 'low'
        : extracted.confidence || 'medium';

  const returnedCandidates = extracted.setNotInCatalog
    ? [
        primaryVariants[0],
        ...slotCandidates.slice(1, 5).map((s) => s.variants[0]).filter(Boolean)
      ].filter(Boolean)
    : hasPrintDoubt
      ? slotCandidates.length > 1
        ? slotCandidates.slice(0, 3).map((s) => s.variants[0]).filter(Boolean)
        : primaryVariants.slice(0, 3)
      : primaryVariants;

  const confirmationReport = {
    cardIdentity: {
      name: primaryVariants[0]?.name || extracted.printedName || extracted.canonicalEnglishName,
      canonicalName: primaryVariants[0]?.englishName || extracted.canonicalEnglishName,
      confidencePct: Math.round((extracted.nameConfidence || 0.88) * 100),
      confidenceState: resolvedConfidence,
      passcode8Digit: extracted.passcode8Digit || null,
      hpNumber: extracted.hpNumber || null
    },
    degradationLevel,
    degradationLabel: levelLabels[degradationLevel] || 'Livello 3',
    matchedZones: extracted.matchedZones || {},
    modelUsed: extracted.modelUsed || GEMINI_MODEL,
    slotCandidates,
    preselectedSlotId: primarySlot.slotId,
    preselectedVariantId,
    edition: extracted.edition || '1st Edition',
    language: langMeta.label,
    languageIso: langIso,
    looksExtendedArt: extracted.looksExtendedArt ?? null,
    printVariants,
    ...(suggestedFinish ? { suggestedFinish } : {}),
    ...(extracted.mtgMatchedBy || extracted.riftboundMatchedBy
      ? { matchedBy: extracted.mtgMatchedBy || extracted.riftboundMatchedBy }
      : {}),
    needsReview,
    ...(reviewReason ? { reviewReason } : {}),
    ...(suggestedArtVariant ? { suggestedArtVariant } : {})
  };

  return {
    ok: true,
    confidenceBand,
    confidence: resolvedConfidence,
    bandReason,
    needsReview,
    ...(reviewReason ? { reviewReason } : {}),
    ...(suggestedArtVariant ? { suggestedArtVariant } : {}),
    ...(suggestedFinish ? { suggestedFinish } : {}),
    ...(extracted.mtgMatchedBy || extracted.riftboundMatchedBy
      ? { matchedBy: extracted.mtgMatchedBy || extracted.riftboundMatchedBy }
      : {}),
    looksExtendedArt: extracted.looksExtendedArt ?? null,
    printVariants,
    preselectedVariantId,
    roiSignature,
    language: langMeta.label,
    languageFlag: langMeta.flag,
    candidates: returnedCandidates,
    confirmationReport
  };
}

module.exports = {
  GEMINI_MODEL,
  GEMINI_MODEL_CHAIN,
  LANGUAGE_MAP,
  extractCardIdentityAndRoi,
  parseMultiRoiByGame,
  resolveCandidatesAndConfidenceBand,
  fetchScryfallJson,
  extractScryfallImages,
  deriveMtgTreatment,
  formatMtgFinishLabel,
  normalizeMtgCollectorNumber
};
