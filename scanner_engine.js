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

const https = require('https');
const { registry } = require('./tcg_architecture/contracts_and_registry');
const { inferFinishFromRarity } = require('./tcg_architecture/four_level_store');

const GEMINI_MODEL = String(process.env.GEMINI_MODEL || 'gemini-3.8-flash').trim() || 'gemini-3.8-flash';
const GEMINI_MODEL_CHAIN = Array.from(
  new Set([GEMINI_MODEL, 'gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-3.5-flash-lite'])
).map((model) => ({ model }));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const externalHttpCache = new Map();
const HTTP_CACHE_TTL_MS = 30 * 60 * 1000;
const keepAliveAgent = new https.Agent({ keepAlive: true, maxSockets: 12 });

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

function postGeminiGenerateContent({ apiKey, model, body, timeoutMs = 30000 }) {
  const payloadStr = JSON.stringify(body);
  const path = `/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: 'generativelanguage.googleapis.com',
        port: 443,
        path,
        method: 'POST',
        agent: keepAliveAgent,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payloadStr, 'utf8')
        }
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          let parsed = null;
          try {
            parsed = raw ? JSON.parse(raw) : null;
          } catch (_) {
            parsed = null;
          }

          if (res.statusCode >= 200 && res.statusCode < 300) {
            if (!parsed) {
              return reject(
                createScannerError(
                  'GEMINI_INVALID_RESPONSE',
                  'Risposta non JSON ricevuta da Gemini API.',
                  `HTTP ${res.statusCode}: ${raw.slice(0, 240)}`,
                  502
                )
              );
            }
            return resolve(parsed);
          }

          const apiErrMsg = parsed?.error?.message || raw.slice(0, 300) || `HTTP ${res.statusCode}`;
          const apiErrStatus = parsed?.error?.status || '';
          const detail = `HTTP ${res.statusCode}${apiErrStatus ? ` (${apiErrStatus})` : ''}: ${apiErrMsg}`;

          if (res.statusCode === 401 || res.statusCode === 403) {
            return reject(
              createScannerError(
                'GEMINI_AUTH_ERROR',
                'Chiave API Gemini non valida o non autorizzata.',
                detail,
                res.statusCode
              )
            );
          }
          if (res.statusCode === 429 || res.statusCode === 503) {
            return reject(
              createScannerError(
                'GEMINI_RATE_LIMIT',
                `Servizio Gemini temporaneamente non disponibile (${res.statusCode}).`,
                detail,
                res.statusCode
              )
            );
          }

          return reject(
            createScannerError(
              `GEMINI_HTTP_${res.statusCode}`,
              `Errore Gemini API (HTTP ${res.statusCode}).`,
              detail,
              res.statusCode >= 400 && res.statusCode < 600 ? res.statusCode : 502
            )
          );
        });
      }
    );

    req.on('error', (err) => {
      reject(
        createScannerError(
          'GEMINI_NETWORK_ERROR',
          'Errore di rete durante la chiamata a Gemini API.',
          err.message || 'Socket error',
          502
        )
      );
    });

    req.setTimeout(timeoutMs, () => {
      req.destroy();
      reject(
        createScannerError(
          'GEMINI_TIMEOUT',
          'Timeout durante la chiamata a Gemini API.',
          `Nessuna risposta entro ${timeoutMs}ms dal modello ${model}.`,
          504
        )
      );
    });

    req.write(payloadStr);
    req.end();
  });
}

function fetchHttpsJsonCached(url, timeoutMs = 4500) {
  const cached = externalHttpCache.get(url);
  if (cached && cached.expiresAt > Date.now()) {
    return Promise.resolve(cached.data);
  }

  return new Promise((resolve) => {
    const req = https.get(
      url,
      {
        agent: keepAliveAgent,
        headers: { 'User-Agent': 'CardVault-Scanner/3.0', Accept: 'application/json' }
      },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try {
              const parsed = JSON.parse(body);
              externalHttpCache.set(url, { data: parsed, expiresAt: Date.now() + HTTP_CACHE_TTL_MS });
              resolve(parsed);
            } catch (_) {
              resolve(null);
            }
          } else {
            resolve(null);
          }
        });
      }
    );
    req.on('error', () => resolve(null));
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      resolve(null);
    });
  });
}

function buildGeminiPrompts(promptGameId) {
  const gameHints = {
    yugioh:
      'Yu-Gi-Oh!: title at top; setCode + collectorNumber below artwork right (e.g. setCode "LDS2", collectorNumber "IT001" or "EN001") or bottom-left for Pendulum; edition ("1st Edition", "1a Edizione", "Limited Edition", "Unlimited") near set code or bottom-left.',
    pokemon:
      'Pokémon: title at top; setCode at bottom-left/right (e.g. "SV04", "MEW", "SWSH12", "SVP") and collectorNumber as fraction (e.g. "123/198") or promo number.',
    magic:
      'Magic: The Gathering: title at top-left; 3-char setCode at bottom-left (e.g. "M21", "MH3", "BLB") alongside language (EN/IT/FR/DE/ES/PT/JP) and collectorNumber (e.g. "0042" or "42/280").',
    riftbound:
      'Riftbound: title at top; setCode and collectorNumber in the card footer.'
  };

  const systemInstruction =
    'You are a high-precision Trading Card Game (TCG) OCR engine tolerant to glare, foil reflections, and slight tilt. ' +
    'Extract ONLY what is visibly printed on the card(s). Ignore lore/effect body text. ' +
    'CRITICAL CHARACTER DISAMBIGUATION for setCode and collectorNumber: ' +
    'never confuse visually similar characters: 0 vs O vs 8 vs B, 1 vs I vs L, 5 vs S, 2 vs Z. ' +
    'Carefully inspect glyph geometry (0 is narrow oval, O is round, 8 has two closed loops, B has a straight left stem; ' +
    '1 has top flag/base serif, I is a straight bar, L has bottom horizontal bar; 5 has flat top bar, S is curved; 2 has curved top + flat base, Z has sharp diagonal). ' +
    'Never hallucinate unreadable characters: if glare hides part of a code, leave that part empty and set confidence to "low" or "medium". ' +
    'If 1 to 3 cards are visible in the same photo, return all of them in the "cards" array ordered left-to-right / top-to-bottom. ' +
    'Return STRICT JSON only matching: ' +
    '{ "cards": [{ "cardName": "", "setCode": "", "collectorNumber": "", "language": "", "edition": "", "confidence": "high|medium|low" }] }.';

  const userPrompt =
    `Active gameId: "${promptGameId}". ${gameHints[promptGameId] || ''} ` +
    'Extract 1-3 visible cards into JSON: ' +
    '{ "cards": [{ "cardName": "exact printed title", "setCode": "set prefix only, e.g. LDS2, M21, SV04", "collectorNumber": "e.g. IT001, 042, 123/198", "language": "it|en|ja|de|fr|es|pt|ko", "edition": "1st Edition|Unlimited|Limited Edition|Standard", "confidence": "high|medium|low" }] }.';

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
  if (gameId === 'mtg') return 'Standard';
  return ed || 'Unlimited';
}

function parseCardEntry(gameId, rawCard) {
  const storeGameId = normalizeStoreGameId(gameId);
  const cardName = String(rawCard?.cardName || rawCard?.name || '').trim();
  const rawSet = String(rawCard?.setCode || '').trim();
  const rawNum = String(rawCard?.collectorNumber || '').trim();
  const confLabel = normalizeConfidence(rawCard?.confidence);
  const nameConfidence = confLabel === 'high' ? 0.95 : confLabel === 'medium' ? 0.72 : 0.45;

  let setCode = null;
  let collectorNumber = null;
  let printedTotalY = null;
  let fullPrintedCode = null;
  let languageIso = normalizeLanguageIso(rawCard?.language);

  const combined = [rawSet, rawNum].filter(Boolean).join(rawSet.includes('-') || !rawNum ? '' : '-');

  if (storeGameId === 'yugioh') {
    const ygoMatch = /\b([A-Z0-9]{2,6})-(IT|EN|DE|FR|SP|ES|PT|JP|AE|KR|[IEGFS])([A-Z]?\d{1,4})\b/i.exec(combined);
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
        const numMatch = /^(IT|EN|DE|FR|SP|ES|PT|JP|AE|KR|[IEGFS])?([A-Z]?\d{1,4})$/i.exec(rawNum);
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
    const frac = /\b(\d{1,4})\/(\d{1,4})\b/.exec(rawNum);
    if (frac) {
      collectorNumber = frac[1];
      printedTotalY = Number(frac[2]);
    } else if (rawNum) {
      collectorNumber = rawNum.replace(/^0+(\d)/, '$1').toUpperCase();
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
  } else {
    if (rawSet) setCode = rawSet.replace(/[^A-Z0-9]/gi, '').toUpperCase() || null;
    if (rawNum) collectorNumber = rawNum.toUpperCase();
  }

  return {
    printedName: cardName,
    canonicalEnglishName: String(rawCard?.enName || cardName).trim(),
    nameConfidence,
    confidence: confLabel,
    footerConfidence: setCode ? 0.9 : 0.4,
    passcode8Digit: rawCard?.passcode && /^\d{8}$/.test(String(rawCard.passcode).trim()) ? String(rawCard.passcode).trim() : null,
    hpNumber: Number(rawCard?.hp) > 0 ? Number(rawCard.hp) : null,
    setCode,
    collectorNumber,
    fullPrintedCode,
    printedTotalY,
    languageIso,
    edition: normalizeEdition(storeGameId, rawCard?.edition),
    observedFinish: String(rawCard?.finish || '').trim(),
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

function conceptMatchesOcrName(concept, ocrName) {
  if (!ocrName || !concept) return true;
  const candidates = [concept.canonicalName, ...Object.values(concept.localizedNames || {})].filter(Boolean);
  if (candidates.length === 0) return true;
  return candidates.some((cName) => namesMatchFuzzy(ocrName, cName));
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
  const chainStartMs = Date.now();
  for (const entry of GEMINI_MODEL_CHAIN) {
    const modelBody = /^gemini-3/i.test(entry.model)
      ? {
          ...requestBody,
          generationConfig: {
            ...requestBody.generationConfig,
            thinkingConfig: { thinkingLevel: 'low' }
          }
        }
      : requestBody;
    try {
      responseJson = await postGeminiGenerateContent({
        apiKey: resolvedApiKey,
        model: entry.model,
        body: modelBody
      });
      modelUsed = entry.model;
      break;
    } catch (err) {
      lastModelErr = err;
      if (err?.errorCode === 'GEMINI_HTTP_404') {
        continue;
      }
      if (err?.errorCode === 'GEMINI_RATE_LIMIT') {
        await sleep(250);
        continue;
      }
      if (err?.errorCode === 'GEMINI_TIMEOUT' && Date.now() - chainStartMs < 45000) {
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

  const cleanedText = rawText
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
    : parsedPayload?.cardName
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
  const primary = parsedCards[0];
  primary.modelUsed = modelUsed;
  primary.detectedCards = parsedCards;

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
      try {
        const ctRes = await h.fetchCardTraderPrice({
          blueprintId: v.externalIds?.cardtraderBlueprintId || null,
          code: v.printedCode,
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
      } catch (_) {}
    }
    if (changed && jobs[0]?.catalogStore) jobs[0].catalogStore.save();
  }, 4500);
}

async function hydrateExternalCandidatesFast(extracted, gameId, catalogStore) {
  const storeGameId = normalizeStoreGameId(gameId);
  const langIso = LANGUAGE_MAP[extracted.languageIso] ? extracted.languageIso : 'it';
  const ocrName = extracted.canonicalEnglishName || extracted.printedName;

  const preCheck = catalogStore.querySlotsThreeLevels({
    gameId: storeGameId,
    setCode: extracted.setCode,
    collectorNumber: extracted.collectorNumber,
    totalY: extracted.printedTotalY,
    ocrName,
    passcode: extracted.passcode8Digit,
    hp: extracted.hpNumber
  });

  if (preCheck.level === 1 && preCheck.slots.length > 0 && preCheck.slots[0].variants.length > 0) {
    if (conceptMatchesOcrName(preCheck.slots[0].concept, ocrName)) {
      return;
    }
    extracted.crossCheckMismatch = true;
    extracted.printDoubt = true;
  }

  if (storeGameId === 'yugioh') {
    let ygoCard = null;
    if (extracted.passcode8Digit) {
      const byId = await fetchHttpsJsonCached(
        `https://db.ygoprodeck.com/api/v7/cardinfo.php?id=${encodeURIComponent(extracted.passcode8Digit)}`
      );
      if (byId?.data?.[0]) ygoCard = byId.data[0];
    }
    if (!ygoCard && ocrName) {
      const byName = await fetchHttpsJsonCached(
        `https://db.ygoprodeck.com/api/v7/cardinfo.php?name=${encodeURIComponent(ocrName)}`
      );
      if (byName?.data?.[0]) ygoCard = byName.data[0];
    }
    if (!ygoCard && ocrName) {
      const fuzzyFull = await fetchHttpsJsonCached(
        `https://db.ygoprodeck.com/api/v7/cardinfo.php?fname=${encodeURIComponent(ocrName)}`
      );
      if (fuzzyFull?.data?.[0]) {
        ygoCard = fuzzyFull.data.find((c) => namesMatchFuzzy(ocrName, c.name)) || fuzzyFull.data[0];
      } else {
        const longestToken = ocrName
          .split(/\s+/)
          .filter((w) => w.length >= 3)
          .sort((a, b) => b.length - a.length)[0];
        if (longestToken) {
          const fuzzyToken = await fetchHttpsJsonCached(
            `https://db.ygoprodeck.com/api/v7/cardinfo.php?fname=${encodeURIComponent(longestToken)}`
          );
          if (fuzzyToken?.data?.[0]) {
            ygoCard = fuzzyToken.data.find((c) => namesMatchFuzzy(ocrName, c.name)) || fuzzyToken.data[0];
          }
        }
      }
    }

    if (ygoCard) {
      extracted.canonicalEnglishName = ygoCard.name;
      const imgSmall = ygoCard.card_images?.[0]?.image_url_small || '';
      const imgLarge = ygoCard.card_images?.[0]?.image_url || '';
      const mod = registry.getModule('yugioh');
      const baseCmPrice = Number(ygoCard.card_prices?.[0]?.cardmarket_price) || 0;

      let targetSets = ygoCard.card_sets || [];
      if (extracted.setCode && targetSets.length > 0) {
        const exactSetMatches = targetSets.filter((cs) => {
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
          targetSets = scored.slice(0, 3).map((s) => s.item);
          extracted.printDoubt = true;
        }
      }

      for (const cs of targetSets.slice(0, 12)) {
        const parsedCs = mod.expansionPolicy.parseSetCode(cs.set_code || '');
        const localizedCode = `${parsedCs.setCode}-${langIso.toUpperCase()}${parsedCs.collectorNumber}`;
        const setUsd = Number(cs.set_price) || 0;
        const eurEst = setUsd > 0 ? Number((setUsd * 0.92).toFixed(2)) : baseCmPrice;

        catalogStore.upsertCatalogChain({
          game: 'yugioh',
          name: extracted.printedName || ygoCard.name,
          englishName: ygoCard.name,
          passcode: String(ygoCard.id || extracted.passcode8Digit || ''),
          expansion: cs.set_name,
          expansionCode: parsedCs.setCode,
          collectorNumber: parsedCs.collectorNumber,
          code: localizedCode,
          rarity: cs.set_rarity || 'Rare',
          finish: inferFinishFromRarity(cs.set_rarity),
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
    if (extracted.setCode && extracted.collectorNumber) {
      const cleanNum = String(extracted.collectorNumber).replace(/^0+(\d)/, '$1');
      const cardObj = await fetchHttpsJsonCached(
        `https://api.scryfall.com/cards/${encodeURIComponent(extracted.setCode.toLowerCase())}/${encodeURIComponent(cleanNum)}`
      );
      if (cardObj && cardObj.object === 'card') {
        const nameMatches =
          !ocrName ||
          namesMatchFuzzy(ocrName, cardObj.name) ||
          namesMatchFuzzy(ocrName, cardObj.printed_name);
        if (nameMatches) {
          scryfallPrints = [cardObj];
        } else {
          extracted.crossCheckMismatch = true;
          extracted.printDoubt = true;
        }
      } else {
        extracted.printDoubt = true;
      }
    }

    if (scryfallPrints.length === 0 && ocrName) {
      let searchRes = null;
      if (extracted.collectorNumber && !extracted.crossCheckMismatch) {
        const q = `"${ocrName}" cn:${String(extracted.collectorNumber).replace(/^0+(\d)/, '$1')}`;
        searchRes = await fetchHttpsJsonCached(
          `https://api.scryfall.com/cards/search?unique=prints&q=${encodeURIComponent(q)}`
        );
      }
      if (!Array.isArray(searchRes?.data) || searchRes.data.length === 0) {
        searchRes = await fetchHttpsJsonCached(
          `https://api.scryfall.com/cards/search?unique=prints&q=${encodeURIComponent(`"${ocrName}"`)}`
        );
      }
      if (Array.isArray(searchRes?.data)) {
        scryfallPrints = searchRes.data;
        if (extracted.setCode && scryfallPrints.length > 1) {
          scryfallPrints = scoreAndSortSetsByCodeSimilarity(
            scryfallPrints,
            extracted.setCode,
            extracted.collectorNumber,
            (sc) => ({ setCode: (sc.set || '').toUpperCase(), collectorNumber: String(sc.collector_number || '') })
          ).map((s) => s.item);
        }
      }
    }

    for (const sc of scryfallPrints.slice(0, 6)) {
      const imgs = sc.image_uris || sc.card_faces?.[0]?.image_uris || {};
      const finishes = Array.isArray(sc.finishes) && sc.finishes.length > 0 ? sc.finishes : ['nonfoil', 'foil'];
      for (const fin of finishes) {
        const finishLabel = fin === 'foil' ? 'Foil' : fin === 'etched' ? 'Etched Foil' : 'Normale (Non-Foil)';
        const eur = Number(fin === 'foil' ? sc.prices?.eur_foil || sc.prices?.eur || 0 : sc.prices?.eur || 0);
        catalogStore.upsertCatalogChain({
          game: 'mtg',
          name: extracted.printedName || sc.printed_name || sc.name,
          englishName: sc.name,
          expansion: sc.set_name,
          expansionCode: (sc.set || '').toUpperCase(),
          printedTotal: sc.card_count || extracted.printedTotalY || null,
          collectorNumber: String(sc.collector_number || '').toUpperCase(),
          code: `${(sc.set || '').toUpperCase()} ${sc.collector_number || ''}`.trim(),
          rarity: `${(sc.rarity || 'rare').charAt(0).toUpperCase() + (sc.rarity || 'rare').slice(1)} • ${finishLabel}`,
          finish: finishLabel,
          edition: 'Standard',
          cardType: sc.type_line || '',
          imageUrl: imgs.small || imgs.normal || '',
          imageUrlLarge: imgs.large || imgs.normal || '',
          cmMin: eur > 0 ? Number((eur * 0.9).toFixed(2)) : 0,
          cmTrend: eur,
          languageIso: langIso
        });
      }
    }
    catalogStore.save();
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
  const ocrName = extracted.canonicalEnglishName || extracted.printedName;

  await hydrateExternalCandidatesFast(extracted, storeGameId, catalogStore);

  let dbQuery = catalogStore.querySlotsThreeLevels({
    gameId: storeGameId,
    setCode: extracted.setCode,
    collectorNumber: extracted.collectorNumber,
    totalY: extracted.printedTotalY,
    ocrName,
    passcode: extracted.passcode8Digit,
    hp: extracted.hpNumber
  });

  // Controllo incrociato Nome <-> Codice Set: se il setCode appartiene a una carta diversa, cerca per cardName
  if (ocrName && dbQuery.slots.length > 0) {
    const matchingSlots = dbQuery.slots.filter((s) => conceptMatchesOcrName(s.concept, ocrName));
    if (matchingSlots.length > 0) {
      dbQuery.slots = matchingSlots;
    } else {
      extracted.crossCheckMismatch = true;
      extracted.printDoubt = true;
      dbQuery = catalogStore.querySlotsThreeLevels({
        gameId: storeGameId,
        setCode: null,
        collectorNumber: null,
        totalY: extracted.printedTotalY,
        ocrName,
        passcode: extracted.passcode8Digit,
        hp: extracted.hpNumber
      });
    }
  }

  // Ordina gli slot per prefisso set / distanza di Levenshtein minima rispetto al setCode letto
  if (dbQuery.slots.length > 1 && extracted.setCode) {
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

  scheduleAsyncCardTraderEnrichment(primaryVariants, langMeta.label, catalogStore, helpers);

  let confidenceBand = 'C';
  let bandReason = '';
  let preselectedVariantId = primaryVariants[0]?.variantId || null;

  if (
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
  } else {
    confidenceBand = 'C';
    bandReason = extracted.crossCheckMismatch
      ? 'Controllo incrociato Nome/Set: codice set corretto tramite nome carta — verifica la stampa.'
      : `${levelLabels[degradationLevel]} — verifica la stampa.`;
  }

  const resolvedConfidence = hasPrintDoubt
    ? 'low'
    : confidenceBand === 'A'
      ? 'high'
      : confidenceBand === 'B'
        ? extracted.confidence === 'low'
          ? 'low'
          : 'medium'
        : extracted.confidence || 'medium';

  const returnedCandidates = hasPrintDoubt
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
    languageIso: langIso
  };

  return {
    ok: true,
    confidenceBand,
    confidence: resolvedConfidence,
    bandReason,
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
  resolveCandidatesAndConfidenceBand
};
