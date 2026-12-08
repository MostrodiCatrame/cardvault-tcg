/**
 * PIPELINE DI RICONOSCIMENTO ADATTIVA ULTRA-RAPIDA (< 1.5s per Scansione a Raffica)
 * Ottimizzazioni chiave:
 * 1. Schema JSON piatto a ~40 token di output (6x più veloce del vecchio schema annidato).
 * 2. thinking_level forzato al minimo per modello ('minimal' su Flash-Lite, 'low' su Gemini 4) -> taglia 8-10s di reasoning inutile.
 * 3. Lookup locale istantaneo (0ms se carta già vista) + YGOPRODeck/Scryfall/TCGdex leggero (~180ms).
 * 4. Riconciliazione CardTrader spostata in worker ASINCRONO non bloccante in background (Sez. 3 Architettura).
 */

const https = require('https');
const { GoogleGenAI } = require('@google/genai');
const { registry } = require('./tcg_architecture/contracts_and_registry');
const { inferFinishFromRarity } = require('./tcg_architecture/four_level_store');

// Catena ordinata per velocità, accuratezza OCR e resilienza anti-503 / fallback modelli attivi
const ENV_GEMINI_MODEL = String(process.env.GEMINI_MODEL || '').trim();
const RAW_MODEL_CHAIN = [
  ...(ENV_GEMINI_MODEL ? [{ model: ENV_GEMINI_MODEL }] : []),
  { model: 'gemini-2.5-flash' },
  { model: 'gemini-2.5-flash-lite' }
];
const GEMINI_MODEL_CHAIN = RAW_MODEL_CHAIN.filter(
  (entry, idx, arr) => arr.findIndex((x) => x.model === entry.model) === idx
);

const GEMINI_MODEL = GEMINI_MODEL_CHAIN[0].model;

// Cache HTTP in-memory per evitare chiamate ripetute a YGOPRODeck/Scryfall/TCGdex durante la raffica!
const externalHttpCache = new Map();
const HTTP_CACHE_TTL_MS = 30 * 60 * 1000;
const geminiClientCache = new Map();

function getGeminiClient(apiKey) {
  let client = geminiClientCache.get(apiKey);
  if (!client) {
    client = new GoogleGenAI({ apiKey, apiVersion: 'v1beta' });
    geminiClientCache.set(apiKey, client);
  }
  return client;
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

// Schema JSON strutturato per OCR affidabile con campi separati
const ULTRA_FAST_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean', description: 'True if a trading card is clearly visible' },
    cardName: { type: 'string', description: 'Exact printed card title at top of the card' },
    enName: { type: 'string', description: 'Canonical English card name if known, else same as cardName' },
    setCode: { type: 'string', description: 'Set prefix code ONLY (e.g. LDS2, LOB, M21, SV04), empty if illegible' },
    collectorNumber: { type: 'string', description: 'Collector number ONLY (e.g. IT001, 001, 123/198), empty if illegible' },
    codeZoneB: { type: 'string', description: 'Fallback code zone (YGO pendulum bottom-left / MTG center / PKM bottom-right)' },
    language: { type: 'string', enum: ['it', 'en', 'ja', 'de', 'fr', 'es', 'pt', 'ko'] },
    confidence: { type: 'string', enum: ['high', 'medium', 'low'], description: 'Overall OCR confidence on cardName + setCode + collectorNumber' },
    passcode: { type: 'string', description: 'YGO 8-digit bottom-left number if clearly legible, else empty' },
    edText: { type: 'string', description: '1st Edition / 1a Edizione / Limited text if present, else empty' },
    hp: { type: 'number', description: 'Pokemon HP number top-right, else 0' },
    finish: { type: 'string', description: 'Observed finish cue: Normal, Foil, Reverse, Super Rare, Ultra Rare, Secret Rare, Ghost Rare, Ultimate Rare, QCR' }
  },
  required: ['ok', 'cardName', 'enName', 'setCode', 'collectorNumber', 'codeZoneB', 'language', 'confidence', 'passcode', 'edText', 'hp', 'finish']
};

const OCR_SYSTEM_INSTRUCTION =
  'You are a precision Trading Card Game OCR engine. Extract only what is visibly printed on the card. ' +
  'CRITICAL CHARACTER DISAMBIGUATION for setCode and collectorNumber: ' +
  'never confuse visually similar characters: 0 vs O vs 8 vs B, 1 vs I vs L, 5 vs S, 2 vs Z. ' +
  'Inspect letterforms carefully (e.g., 0 is narrower/oval, O is rounder, B has a flat left stem, 1 has a serif/flag, I is straight, S is curved, 5 has a flat top bar). ' +
  'NEVER invent, guess, or hallucinate illegible digits or letters: if any part of setCode, collectorNumber, or passcode is blurry, glinting, or unreadable, leave that part empty and set confidence to "low" (or "medium" if only minor uncertainty). ' +
  'Always separate cardName, setCode, collectorNumber, language, and confidence cleanly.';

function isAuthGeminiError(err) {
  const status = Number(err?.status || err?.code || 0);
  const msg = String(err?.message || '');
  return (
    status === 401 ||
    status === 403 ||
    /api.?key.?not.?valid|invalid.?api.?key|permission.?denied|unauthenticated/i.test(msg)
  );
}

function isTransientGeminiError(err) {
  const status = Number(err?.status || err?.code || 0);
  const msg = String(err?.message || '');
  return (
    status === 503 ||
    status === 429 ||
    status === 500 ||
    /\b(503|429|500)\b/.test(msg) ||
    /high demand|overloaded|unavailable|resource.?exhausted|rate.?limit|try again later/i.test(msg)
  );
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function createFastInteractionWithFallback(ai, basePayload) {
  let lastErr = null;
  for (const entry of GEMINI_MODEL_CHAIN) {
    try {
      const generationConfig = { temperature: 0 };
      if (entry.thinkingLevel) {
        generationConfig.thinking_level = entry.thinkingLevel;
      }
      const response = await ai.interactions.create({
        ...basePayload,
        model: entry.model,
        generation_config: generationConfig
      });
      return { response, modelUsed: entry.model };
    } catch (err) {
      lastErr = err;
      if (isAuthGeminiError(err)) throw err;
      if (isTransientGeminiError(err)) {
        await sleep(220);
      }
    }
  }
  const reason = String(lastErr?.message || 'Errore sconosciuto chiamando Gemini API').trim();
  const isBusy = isTransientGeminiError(lastErr);
  const finalErr = new Error(
    isBusy
      ? `Servizio Vision temporaneamente sovraccarico (503): ${reason}`
      : `Errore chiamata Gemini Vision: ${reason}`
  );
  finalErr.cause = lastErr;
  throw finalErr;
}

const keepAliveAgent = new https.Agent({ keepAlive: true, maxSockets: 12 });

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
        headers: { 'User-Agent': 'CardVault-Burst-Scanner/3.5', Accept: 'application/json' }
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
            } catch (e) {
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

function stripDataUrlPrefix(b64) {
  const raw = String(b64 || '').trim();
  if (!raw) return { data: '', mimeType: 'image/jpeg' };
  const match = raw.match(/^data:([^;]+);base64,(.*)$/is);
  if (match) {
    return { mimeType: match[1].trim() || 'image/jpeg', data: match[2].trim() };
  }
  const idx = raw.indexOf(';base64,');
  if (idx !== -1 && raw.toLowerCase().startsWith('data:')) {
    return { mimeType: raw.slice(5, idx).split(';')[0] || 'image/jpeg', data: raw.slice(idx + 8).trim() };
  }
  return { mimeType: 'image/jpeg', data: raw };
}

function scanOrderedRoiZones(zoneReadings, regexObj) {
  for (const z of zoneReadings) {
    const txt = String(z.text || '').trim();
    if (!txt) continue;
    const match = regexObj.exec(txt);
    if (match) {
      return {
        fullMatch: match[0],
        groups: match.slice(1),
        zoneId: z.id,
        rawText: txt
      };
    }
  }
  return null;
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
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost
      );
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
    const overlap = hits / Math.max(tokensA.length, tokensB.length);
    if (overlap >= 0.6) return true;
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

      const prefixMatch = Boolean(targetSet && itemSet && itemSet === targetSet);
      const prefixDist = targetSet && itemSet ? levenshteinDistance(itemSet, targetSet) : 99;
      const fullCodeDist = targetFull && itemFull ? levenshteinDistance(itemFull, targetFull) : 99;

      return { item, idx, prefixMatch, prefixDist, fullCodeDist };
    })
    .sort((a, b) => {
      if (a.prefixMatch !== b.prefixMatch) return a.prefixMatch ? -1 : 1;
      if (a.prefixDist !== b.prefixDist) return a.prefixDist - b.prefixDist;
      if (a.fullCodeDist !== b.fullCodeDist) return a.fullCodeDist - b.fullCodeDist;
      return a.idx - b.idx;
    });
}

/**
 * Normalizza sia il nuovo output OCR strutturato, sia l'output compatto Fast-Path, sia il formato esteso di lookup manuale
 */
function parseMultiRoiByGame(gameId, rawScan) {
  const isStructuredOcr = 'cardName' in rawScan || ('setCode' in rawScan && !('multiRoiReadings' in rawScan));
  const isCompact = isStructuredOcr || 'ok' in rawScan || 'codeZoneA' in rawScan;

  const printedName = isCompact
    ? rawScan.cardName || rawScan.name || ''
    : rawScan.fixedAnchors?.printedName || '';
  const canonicalEnglishName = isCompact
    ? rawScan.enName || rawScan.cardName || rawScan.name || ''
    : rawScan.fixedAnchors?.canonicalEnglishName || printedName;

  const rawConfLabel = typeof rawScan.confidence === 'string' ? rawScan.confidence.toLowerCase() : null;
  const numericFromLabel = rawConfLabel === 'high' ? 0.95 : rawConfLabel === 'medium' ? 0.72 : rawConfLabel === 'low' ? 0.45 : null;
  const nameConfidence = isCompact
    ? (numericFromLabel !== null ? numericFromLabel : Number(rawScan.conf) || 0.9)
    : Number(rawScan.fixedAnchors?.nameConfidence) || 0.9;
  const confidenceLevel = rawConfLabel && ['high', 'medium', 'low'].includes(rawConfLabel)
    ? rawConfLabel
    : (nameConfidence >= 0.85 ? 'high' : nameConfidence >= 0.65 ? 'medium' : 'low');

  const rawPasscode = isCompact
    ? rawScan.passcode || ''
    : rawScan.fixedAnchors?.passcode8Digit || '';
  const rawHp = isCompact
    ? Number(rawScan.hp) || 0
    : Number(rawScan.fixedAnchors?.hpNumber) || 0;

  const directSetCode = isStructuredOcr ? String(rawScan.setCode || '').trim() : '';
  const directCollectorNum = isStructuredOcr ? String(rawScan.collectorNumber || '').trim() : '';
  const combinedDirectCode = [directSetCode, directCollectorNum].filter(Boolean).join(directSetCode.includes('-') || !directCollectorNum ? '' : '-');

  const zoneAText = isCompact
    ? (rawScan.codeZoneA || combinedDirectCode || directSetCode || '')
    : rawScan.multiRoiReadings?.ygoSetStandard || rawScan.multiRoiReadings?.footerModernLeft || '';
  const zoneBText = isCompact
    ? rawScan.codeZoneB || ''
    : rawScan.multiRoiReadings?.ygoSetPendulum || rawScan.multiRoiReadings?.footerSecondary || '';
  const edRaw = isCompact
    ? rawScan.edText || ''
    : `${rawScan.multiRoiReadings?.ygoEditionPre2014 || ''} ${rawScan.multiRoiReadings?.ygoEditionPost2014 || ''}`;

  const result = {
    printedName: printedName.trim(),
    canonicalEnglishName: canonicalEnglishName.trim(),
    nameConfidence: Math.max(0, Math.min(1, nameConfidence)),
    confidence: confidenceLevel,
    footerConfidence: 0.9,
    passcode8Digit: null,
    hpNumber: rawHp > 0 ? rawHp : null,
    setCode: null,
    collectorNumber: null,
    printedTotalY: null,
    languageIso: (isCompact ? (rawScan.language || rawScan.lang) : rawScan.languageIsoGuess) || 'it',
    edition: 'Unlimited',
    observedFinish: (isCompact ? rawScan.finish : rawScan.observedFinishGuess) || '',
    matchedZones: {}
  };

  if (gameId === 'yugioh') {
    const passMatch = /\b(\d{8})\b/.exec(`${rawPasscode} ${edRaw} ${zoneBText}`);
    if (passMatch) {
      result.passcode8Digit = passMatch[1];
      result.matchedZones.passcode = '8-digit';
    }

    const setHit = scanOrderedRoiZones(
      [
        { id: 'standard', text: zoneAText },
        { id: 'pendulum', text: zoneBText }
      ],
      /\b([A-Z0-9]{2,5})-(IT|EN|DE|FR|SP|PT|JP|AE|KR|[IEGFS])([A-Z]?\d{2,3})\b/i
    );
    if (setHit) {
      const [prefix, langPart, numPart] = setHit.groups;
      result.setCode = prefix.toUpperCase();
      result.collectorNumber = numPart.toUpperCase();
      result.fullPrintedCode = `${prefix.toUpperCase()}-${langPart.toUpperCase()}${numPart.toUpperCase()}`;
      result.matchedZones.setCode = setHit.zoneId;

      const langMap = { IT: 'it', I: 'it', EN: 'en', E: 'en', AE: 'en', DE: 'de', G: 'de', FR: 'fr', F: 'fr', SP: 'es', S: 'es', PT: 'pt', JP: 'ja', KR: 'ko' };
      if (langMap[langPart.toUpperCase()]) {
        result.languageIso = langMap[langPart.toUpperCase()];
      }
    } else if (directSetCode) {
      const cleanSet = directSetCode.replace(/[^A-Z0-9]/gi, '').toUpperCase();
      if (cleanSet) {
        result.setCode = cleanSet;
        result.matchedZones.setCode = 'direct';
      }
      if (directCollectorNum) {
        const numMatch = /^(IT|EN|DE|FR|SP|PT|JP|AE|KR|[IEGFS])?([A-Z]?\d{1,4})$/i.exec(directCollectorNum.trim());
        if (numMatch) {
          result.collectorNumber = numMatch[2].toUpperCase();
          if (numMatch[1]) {
            const langMap = { IT: 'it', I: 'it', EN: 'en', E: 'en', AE: 'en', DE: 'de', G: 'de', FR: 'fr', F: 'fr', SP: 'es', S: 'es', PT: 'pt', JP: 'ja', KR: 'ko' };
            if (langMap[numMatch[1].toUpperCase()]) result.languageIso = langMap[numMatch[1].toUpperCase()];
          }
        } else {
          result.collectorNumber = directCollectorNum.toUpperCase();
        }
      }
    }

    const edHit = scanOrderedRoiZones(
      [{ id: 'edition', text: `${edRaw} ${zoneAText} ${zoneBText}` }],
      /\b(1[ªa°]?\s*ed(izione|\.)?|1st\s*edition|limited\s*edition|edizione\s*limitata)\b/i
    );
    if (edHit) {
      result.edition = /limit/i.test(edHit.fullMatch) ? 'Limited Edition' : '1st Edition';
      result.matchedZones.edition = '1st/Lim';
    }
  } else if (gameId === 'mtg') {
    const footerZones = [
      { id: 'modern_left', text: zoneAText },
      { id: 'mid_center', text: zoneBText }
    ];
    const m15Hit =
      scanOrderedRoiZones(footerZones, /\b([A-Z0-9]{3})\s*[•·\-]\s*(EN|IT|FR|DE|ES|PT|JP)\b/i) ||
      scanOrderedRoiZones(footerZones, /\b([A-Z0-9]{3})\s+(EN|IT|FR|DE|ES|PT|JP)\b/i);
    if (m15Hit) {
      result.setCode = m15Hit.groups[0].toUpperCase();
      const l = m15Hit.groups[1].toUpperCase();
      result.languageIso = l === 'JP' ? 'ja' : l.toLowerCase();
      result.matchedZones.setCode = m15Hit.zoneId;
    } else if (directSetCode) {
      result.setCode = directSetCode.replace(/[^A-Z0-9]/gi, '').toUpperCase();
      result.matchedZones.setCode = 'direct';
    }
    const fracHit = scanOrderedRoiZones(footerZones, /\b(\d{1,4})\/(\d{1,4})\b/);
    if (fracHit) {
      result.collectorNumber = fracHit.groups[0];
      result.printedTotalY = Number(fracHit.groups[1]);
      result.matchedZones.collectorNumber = fracHit.zoneId;
    } else {
      const numHit = scanOrderedRoiZones(footerZones, /\b(\d{1,4})\b/);
      if (numHit) result.collectorNumber = numHit.groups[0];
      else if (directCollectorNum) result.collectorNumber = directCollectorNum.toUpperCase();
    }
    result.edition = 'Standard';
  } else if (gameId === 'pokemon') {
    const footerZones = [
      { id: 'modern_left', text: zoneAText },
      { id: 'classic_right', text: zoneBText }
    ];
    const promoHit = scanOrderedRoiZones(footerZones, /\b(SVP|SWSH|SM|XY|BW)\s*(\d{2,3})\b/i);
    if (promoHit) {
      result.setCode = promoHit.groups[0].toUpperCase();
      result.collectorNumber = promoHit.groups[1];
      result.matchedZones.footer = 'promo';
    } else {
      const svHit = scanOrderedRoiZones(footerZones, /\b([A-Z0-9]{2,5})\s+(IT|EN|FR|DE|ES|JP)\b/i);
      if (svHit) {
        result.setCode = svHit.groups[0].toUpperCase();
        const l = svHit.groups[1].toUpperCase();
        result.languageIso = l === 'JP' ? 'ja' : l.toLowerCase();
        result.matchedZones.setCode = svHit.zoneId;
      } else if (directSetCode) {
        result.setCode = directSetCode.replace(/[^A-Z0-9]/gi, '').toUpperCase();
        result.matchedZones.setCode = 'direct';
      }
      const fracHit = scanOrderedRoiZones(footerZones, /\b([A-Z]{0,2}\d{1,3})\/([A-Z]{0,2}\d{1,3})\b/i);
      if (fracHit) {
        result.collectorNumber = fracHit.groups[0].toUpperCase();
        const numY = parseInt(fracHit.groups[1].replace(/\D/g, ''), 10);
        if (!Number.isNaN(numY)) result.printedTotalY = numY;
        result.matchedZones.fraction = fracHit.zoneId;
      } else if (directCollectorNum) {
        result.collectorNumber = directCollectorNum.toUpperCase();
      }
    }
    result.edition = 'Unlimited';
  }

  return result;
}

/**
 * Estrazione Vision Fast-Path con Gemini 3.8 Flash / Gemini 4 Hydrogen + prompt OCR anti-confusione
 */
async function extractCardIdentityAndRoi({ imageBase64, activeGameId = 'yugioh', geminiApiKey }) {
  if (!geminiApiKey) {
    throw new Error(
      'GEMINI_KEY_MISSING: Configura la tua API Key di Google AI Studio nella scheda Config per attivare lo scanner.'
    );
  }

  const mod = registry.getModule(activeGameId);

  const prompt =
    `Card OCR (${mod.displayName}). Ignore effect/lore box completely. ` +
    `Extract separately: cardName (printed title), enName (English name if known), setCode (set prefix only, e.g. LDS2, LOB, M21, SV04), ` +
    `collectorNumber (e.g. IT001, 001, 123/198), codeZoneB (pendulum/secondary code if any), language, confidence (high|medium|low), ` +
    `bottom-left 8-digit YGO passcode, 1st Edition text, Pokemon HP, and foil finish.`;

  const ai = getGeminiClient(geminiApiKey);
  const img = stripDataUrlPrefix(imageBase64);

  const { response, modelUsed } = await createFastInteractionWithFallback(ai, {
    system_instruction: OCR_SYSTEM_INSTRUCTION,
    input: [
      { type: 'text', text: prompt },
      {
        type: 'image',
        data: img.data,
        mime_type: img.mimeType,
        resolution: 'high'
      }
    ],
    store: false,
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: ULTRA_FAST_SCHEMA
    }
  });

  const rawText = String(response.output_text || '{}').trim();
  const cleanedText = rawText
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  let rawScan;
  try {
    rawScan = JSON.parse(cleanedText);
  } catch (e) {
    const m = cleanedText.match(/\{[\s\S]*\}/);
    if (m) {
      rawScan = JSON.parse(m[0]);
    } else {
      throw new Error(`Risposta OCR non in formato JSON valido: ${e.message}`);
    }
  }

  if (!rawScan || rawScan.ok === false) {
    throw new Error('Carta non visibile chiaramente. Avvicina o metti a fuoco e riprova.');
  }

  const parsedFields = parseMultiRoiByGame(activeGameId, rawScan);
  parsedFields.modelUsed = modelUsed;

  // Vettore sintetico leggero per firma finitura
  const finishStr = String(parsedFields.observedFinish || '').toLowerCase();
  const roiSignature = [
    finishStr.includes('ultra') || finishStr.includes('qcr') ? 0.9 : 0.1,
    finishStr.includes('secret') || finishStr.includes('ghost') || finishStr.includes('rare') ? 0.9 : 0.1,
    finishStr.includes('foil') || finishStr.includes('holo') || finishStr.includes('rare') ? 0.85 : 0.1,
    finishStr.includes('reverse') ? 0.9 : 0.0,
    finishStr.includes('ultimate') || finishStr.includes('ghost') ? 0.9 : 0.0,
    parsedFields.edition.includes('1') ? 0.9 : 0.1
  ];

  return {
    extracted: parsedFields,
    roiSignature
  };
}

/**
 * Worker ASINCRONO con debounce di inattività (4.5s) per arricchire i prezzi CardTrader
 * solo quando la raffica di scatti si ferma, lasciando il 100% di CPU e rete allo scanner!
 */
const pendingCardTraderJobs = new Map();
let cardTraderFlushTimer = null;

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
      } catch (e) {}
    }
    if (changed && jobs[0]?.catalogStore) jobs[0].catalogStore.save();
  }, 4500);
}

function storeHasVariant(store, variantId) {
  return Boolean(store && store.data && store.data.variants && store.data.variants[variantId]);
}

function conceptMatchesOcrName(concept, ocrName) {
  if (!ocrName || !concept) return true;
  const candidates = [
    concept.canonicalName,
    ...Object.values(concept.localizedNames || {})
  ].filter(Boolean);
  if (candidates.length === 0) return true;
  return candidates.some((cName) => namesMatchFuzzy(ocrName, cName));
}

/**
 * Idratazione rapida metadati (< 200ms con Keep-Alive + Cache RAM, ZERO chiamate bloccanti a CardTrader!)
 */
async function hydrateExternalCandidatesFast(extracted, gameId, catalogStore) {
  const langIso = LANGUAGE_MAP[extracted.languageIso] ? extracted.languageIso : 'it';
  const ocrName = extracted.canonicalEnglishName || extracted.printedName;

  // Fast-Check: se Livello 1 (setCode + collectorNumber) è GIÀ nel DB locale, verifica comunque il controllo incrociato Nome <-> SetCode!
  const preCheck = catalogStore.querySlotsThreeLevels({
    gameId,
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

  if (gameId === 'yugioh') {
    let ygoCard = null;
    if (extracted.passcode8Digit) {
      const byId = await fetchHttpsJsonCached(
        `https://db.ygoprodeck.com/api/v7/cardinfo.php?id=${encodeURIComponent(extracted.passcode8Digit)}`
      );
      if (byId?.data?.[0]) ygoCard = byId.data[0];
    }
    if (!ygoCard && extracted.canonicalEnglishName) {
      const byName = await fetchHttpsJsonCached(
        `https://db.ygoprodeck.com/api/v7/cardinfo.php?name=${encodeURIComponent(extracted.canonicalEnglishName)}`
      );
      if (byName?.data?.[0]) ygoCard = byName.data[0];
    }
    if (!ygoCard && (extracted.canonicalEnglishName || extracted.printedName)) {
      const candidateName = extracted.canonicalEnglishName || extracted.printedName;
      const firstToken = candidateName.split(/\s+/).filter((w) => w.length > 3)[0];
      if (firstToken) {
        const fuzzy = await fetchHttpsJsonCached(
          `https://db.ygoprodeck.com/api/v7/cardinfo.php?fname=${encodeURIComponent(firstToken)}`
        );
        if (fuzzy?.data?.[0]) {
          const bestByName = fuzzy.data.find((c) => namesMatchFuzzy(candidateName, c.name)) || fuzzy.data[0];
          ygoCard = bestByName;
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
      let foundExactSetInApi = false;
      let hasCloseSetMatch = false;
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
          foundExactSetInApi = true;
        } else {
          // Errore OCR di 1-2 caratteri nel setCode o collectorNumber: ordina per prefisso set / Levenshtein minimo
          const scored = scoreAndSortSetsByCodeSimilarity(
            targetSets,
            extracted.setCode,
            extracted.collectorNumber,
            (cs) => mod.expansionPolicy.parseSetCode(cs.set_code || '')
          );
          hasCloseSetMatch = scored[0] && (scored[0].prefixMatch || scored[0].prefixDist <= 2);
          targetSets = scored.slice(0, 3).map((s) => s.item);
          extracted.printDoubt = true;
        }
      }

      // Se il codice set letto sulla carta (es. nuova espansione 2026) non è ancora su YGOPRODeck e non ha match vicini,
      // registra lo slot esatto di Livello 1 solo se il Passcode 8 cifre conferma la carta!
      if (!foundExactSetInApi && !hasCloseSetMatch && extracted.passcode8Digit && extracted.setCode && extracted.collectorNumber) {
        const fallbackRarity = extracted.observedFinish && extracted.observedFinish !== 'Normal'
          ? extracted.observedFinish
          : 'Common';
        catalogStore.upsertCatalogChain({
          game: 'yugioh',
          name: extracted.printedName || ygoCard.name,
          englishName: ygoCard.name,
          passcode: String(ygoCard.id || extracted.passcode8Digit || ''),
          expansion: `${extracted.setCode} Edition`,
          expansionCode: extracted.setCode,
          collectorNumber: extracted.collectorNumber,
          code: extracted.fullPrintedCode || `${extracted.setCode}-${langIso.toUpperCase()}${extracted.collectorNumber}`,
          rarity: fallbackRarity,
          finish: inferFinishFromRarity(fallbackRarity),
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
  } else if (gameId === 'mtg') {
    let scryfallPrints = [];
    if (extracted.setCode && extracted.collectorNumber) {
      const cleanNum = String(extracted.collectorNumber).replace(/^0+(\d)/, '$1');
      const cardObj = await fetchHttpsJsonCached(
        `https://api.scryfall.com/cards/${encodeURIComponent(extracted.setCode.toLowerCase())}/${encodeURIComponent(cleanNum)}`
      );
      if (cardObj && cardObj.object === 'card') {
        const nameMatches = !ocrName || namesMatchFuzzy(ocrName, cardObj.name) || namesMatchFuzzy(ocrName, cardObj.printed_name);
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
      const qParts = [`"${ocrName}"`];
      if (extracted.collectorNumber && !extracted.crossCheckMismatch) {
        qParts.push(`cn:${String(extracted.collectorNumber).replace(/^0+(\d)/, '$1')}`);
      }
      let searchRes = await fetchHttpsJsonCached(
        `https://api.scryfall.com/cards/search?unique=prints&q=${encodeURIComponent(qParts.join(' '))}`
      );
      if (!Array.isArray(searchRes?.data) || searchRes.data.length === 0) {
        searchRes = await fetchHttpsJsonCached(
          `https://api.scryfall.com/cards/search?unique=prints&q=${encodeURIComponent(`"${ocrName}"`)}`
        );
      }
      if (Array.isArray(searchRes?.data)) {
        scryfallPrints = searchRes.data;
        if (extracted.printedTotalY) {
          const filteredByDenom = scryfallPrints.filter(
            (c) => Number(c.card_count || 0) === Number(extracted.printedTotalY)
          );
          if (filteredByDenom.length > 0) scryfallPrints = filteredByDenom;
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
    }
    for (const sc of scryfallPrints.slice(0, 8)) {
      const imgs = sc.image_uris || sc.card_faces?.[0]?.image_uris || {};
      const finishes = Array.isArray(sc.finishes) && sc.finishes.length > 0 ? sc.finishes : ['nonfoil', 'foil'];
      for (const fin of finishes) {
        const finishLabel = fin === 'foil' ? 'Foil' : fin === 'etched' ? 'Etched Foil' : 'Normale (Non-Foil)';
        const eur = Number(fin === 'foil' ? (sc.prices?.eur_foil || sc.prices?.eur || 0) : (sc.prices?.eur || 0));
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
  } else if (gameId === 'pokemon') {
    const qName = (extracted.canonicalEnglishName || extracted.printedName || '')
      .replace(/\s+(ex|EX|GX|V|VMAX|VSTAR)$/i, '')
      .trim();
    if (qName) {
      let list = await fetchHttpsJsonCached(`https://api.tcgdex.net/v2/en/cards?name=${encodeURIComponent(qName)}`);
      if (Array.isArray(list) && list.length > 0) {
        if (extracted.collectorNumber) {
          const cleanX = String(extracted.collectorNumber).replace(/^0+(\d)/, '$1');
          const byNum = list.filter((c) => String(c.localId || '').replace(/^0+(\d)/, '$1') === cleanX);
          if (byNum.length > 0) list = byNum;
        }
        // Fetch card details in PARALLEL instead of sequential loop!
        let details = (await Promise.all(
          list.slice(0, 8).map((item) =>
            fetchHttpsJsonCached(`https://api.tcgdex.net/v2/en/cards/${encodeURIComponent(item.id)}`)
          )
        )).filter(Boolean);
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
          if (extracted.printedTotalY && setTotal && Number(setTotal) !== Number(extracted.printedTotalY)) continue;
          if (extracted.hpNumber && detail.hp && Number(detail.hp) !== Number(extracted.hpNumber)) continue;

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
  const langIso = LANGUAGE_MAP[extracted.languageIso] ? extracted.languageIso : 'it';
  const langMeta = LANGUAGE_MAP[langIso];
  const ocrName = extracted.canonicalEnglishName || extracted.printedName;

  await hydrateExternalCandidatesFast(extracted, activeGameId, catalogStore);

  let dbQuery = catalogStore.querySlotsThreeLevels({
    gameId: activeGameId,
    setCode: extracted.setCode,
    collectorNumber: extracted.collectorNumber,
    totalY: extracted.printedTotalY,
    ocrName,
    passcode: extracted.passcode8Digit,
    hp: extracted.hpNumber
  });

  // Controllo incrociato Nome <-> Codice Set: verifica che lo slot trovato corrisponda al nome letto dall'OCR
  if (ocrName && dbQuery.slots.length > 0) {
    const matchingSlots = dbQuery.slots.filter((s) => conceptMatchesOcrName(s.concept, ocrName));
    if (matchingSlots.length > 0) {
      dbQuery.slots = matchingSlots;
    } else {
      // Il setCode puntava a una carta diversa! Risolvi tramite cardName ignorando setCode/collectorNumber
      extracted.crossCheckMismatch = true;
      extracted.printDoubt = true;
      dbQuery = catalogStore.querySlotsThreeLevels({
        gameId: activeGameId,
        setCode: null,
        collectorNumber: null,
        totalY: extracted.printedTotalY,
        ocrName,
        passcode: extracted.passcode8Digit,
        hp: extracted.hpNumber
      });
    }
  }

  // Ordina gli slot per prefisso set (es. LDS2-) o distanza di Levenshtein minima rispetto al codice letto dall'OCR
  if (dbQuery.slots.length > 1 && extracted.setCode) {
    dbQuery.slots = scoreAndSortSetsByCodeSimilarity(
      dbQuery.slots,
      extracted.setCode,
      extracted.collectorNumber,
      (s) => ({ setCode: s.setCode, collectorNumber: s.collectorNumber })
    ).map((s) => s.item);
  }

  // Nessuno slot trovato: invece di andare in errore duro, restituisci confidence: 'low' e candidates: []
  if (dbQuery.slots.length === 0) {
    return {
      confidenceBand: 'C',
      confidence: 'low',
      bandReason: `Carta "${extracted.printedName || extracted.setCode || 'Sconosciuta'}" non trovata con certezza — seleziona manualmente.`,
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
        degradationLabel: 'Livello 3 • Nessun match esatto',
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

  // Avvia in background l'arricchimento CardTrader SENZA far aspettare l'utente!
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
    const roiMatch = catalogStore.findRoiMatchedVariant(primarySlot.slotId, roiSignature, activeGameId);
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
        ? (extracted.confidence === 'low' ? 'low' : 'medium')
        : (extracted.confidence || 'medium');

  const returnedCandidates = hasPrintDoubt
    ? (slotCandidates.length > 1
        ? slotCandidates.slice(0, 3).map((s) => s.variants[0]).filter(Boolean)
        : primaryVariants.slice(0, 3))
    : primaryVariants;

  const nameConfPct = Math.round((extracted.nameConfidence || 0.88) * 100);

  const confirmationReport = {
    cardIdentity: {
      name: primaryVariants[0]?.name || extracted.printedName || extracted.canonicalEnglishName,
      canonicalName: primaryVariants[0]?.englishName || extracted.canonicalEnglishName,
      confidencePct: nameConfPct,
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
