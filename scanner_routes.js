/**
 * HTTP Routes per Architettura Multi-TCG v2 (Nucleo Condiviso + Compartimenti Stagni + 4 Livelli + Sinergie PMI)
 * Rotte servite:
 *   - GET  /api/scanner/status
 *   - POST /api/scanner/set-gemini-key
 *   - POST /api/scanner/analyze          (Pipeline 3 Bande A/B/C senza Grading!)
 *   - POST /api/scanner/lookup-code      (Lookup/Disambiguazione manuale da codice/nome)
 *   - POST /api/scanner/confirm-variant  (Conferma o Annulla (+1 / -1) in UserInventory + salvataggio ROI + badge Set%)
 *   - GET  /api/arch/workspaces          (Lista compartimenti stagni registrati + Feature Flags + KPI Globali)
 *   - GET  /api/arch/inventory           (Inventario 4° livello filtrato per gameId)
 *   - POST /api/arch/inventory/add       (Inserimento diretto da Ricerca Manuale: upsert 4 livelli + inventario)
 *   - GET  /api/catalog/search           (Ricerca catalogo leggero server-side, focus Riftbound con cache 30m)
 *   - GET  /api/arch/expansions          (UserExpansionProgress: Base, Full, Master, Playset + costo residuo)
 *   - GET  /api/arch/binder              (Binder View 3x3 + idratazione completa slot espansione + Want List)
 *   - GET  /api/arch/search              (Ricerca avanzata multi-criterio stile Scryfall)
 *   - GET  /api/arch/synergies           (Motore statistico co-occorrenza PMI / Lift su decklist reali)
 *   - GET  /api/arch/gap-analysis        (Killer Feature: Collezione -> Mazzo Meta + costo mancanti)
 */

const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');
const { URL } = require('url');
const dbClient = require('./db/client');
const {
  GEMINI_MODEL,
  extractCardIdentityAndRoi,
  parseMultiRoiByGame,
  resolveCandidatesAndConfidenceBand,
  fetchScryfallJson,
  extractScryfallImages,
  deriveMtgTreatment,
  formatMtgFinishLabel,
  normalizeMtgCollectorNumber
} = require('./scanner_engine');
const {
  fetchScryfallCollection,
  extractScryfallPriceByFinish,
  extractScryfallImages: extractMtgScryfallImages,
  extractScryfallMechanics
} = require('./tcg_architecture/mtg_scryfall_service');
const { registry } = require('./tcg_architecture/contracts_and_registry');
const {
  FourLevelCatalogStore,
  inferFinishFromRarity,
  normalizeCanonicalFinish,
  normalizeCanonicalGameId,
  normalizeCanonicalLanguage,
  isRiftboundFoilOnlyRarity,
  buildCanonicalVariantId,
  buildCanonicalInventoryId
} = require('./tcg_architecture/four_level_store');
const {
  computeStatisticalSynergies,
  computeSynergiesWithFallback,
  runDeckGapAnalysis,
  runDynamicDeckGapAnalysis
} = require('./tcg_architecture/meta_synergy_engine');
const metaDeckRepository = require('./tcg_architecture/meta_deck_repository');
const riftboundDotggService = require('./tcg_architecture/riftbound_dotgg_service');

/**
 * Hook leggero sincrono (zero latenza di rete): ricava l'archetipo della carta dalla cache 24h
 * o dai metadati locali e conta le carte possedute nello stesso archetipo.
 * Se il metadato non è ancora in cache, avvia un warm-up asincrono in background senza bloccare il salvataggio.
 */
function buildLightweightArchetypeHint(store, concept, gameId = 'yugioh') {
  if (!concept) return { archetype: null, ownedCardsCount: 0 };
  const gId = normalizeCanonicalGameId(gameId || concept.gameId || 'yugioh');
  const cachedMeta = gId === 'yugioh' ? metaDeckRepository.getCachedCardMetadata(concept) : undefined;
  let archetype = (concept.archetype && String(concept.archetype).trim()) || cachedMeta?.archetype || null;

  // Warm-up non bloccante se la carta non è ancora stata interrogata su YGOPRODeck
  if (gId === 'yugioh' && cachedMeta === undefined) {
    metaDeckRepository
      .resolveCardsMetadataBatch([
        {
          conceptId: concept.conceptId,
          passcode: concept.passcode,
          canonicalName: concept.canonicalName,
          localizedNames: concept.localizedNames
        }
      ])
      .catch(() => {});
  }

  if (!archetype) {
    return { archetype: null, ownedCardsCount: 0 };
  }

  const targetNorm = metaDeckRepository.normalizeCardName(archetype);
  const conceptMaps = store.getConceptMapsForGapAnalysis(gId);
  const conceptsById = store.data?.concepts || {};
  let ownedCardsCount = 0;

  if (conceptMaps && conceptMaps.ownedByConceptId instanceof Map) {
    for (const [cid, qty] of conceptMaps.ownedByConceptId.entries()) {
      if (!qty || qty <= 0) continue;
      const c = conceptsById[cid];
      if (!c) continue;
      const cMeta = gId === 'yugioh' ? metaDeckRepository.getCachedCardMetadata(c) : null;
      const cArch = c.archetype || cMeta?.archetype || '';
      if (cArch && metaDeckRepository.normalizeCardName(cArch) === targetNorm) {
        ownedCardsCount += Number(qty) || 0;
      }
    }
  }

  return { archetype, ownedCardsCount };
}

let sharedCatalogStore = null;
let runtimeGeminiApiKey = '';
let geminiKeyHydrated = false;

const CATALOG_SEARCH_CACHE_TTL_MS = 30 * 60 * 1000;
const catalogSearchCache = new Map();

function httpsGetJson(url, headers = {}, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers }, (res) => {
      let data = '';
      res.on('data', (chunk) => {
        data += chunk;
      });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const err = new Error(`HTTP ${res.statusCode}`);
          err.status = res.statusCode;
          return reject(err);
        }
        try {
          resolve(data ? JSON.parse(data) : {});
        } catch (e) {
          reject(new Error('Risposta JSON non valida dal provider esterno'));
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      const err = new Error('Timeout provider esterno');
      err.code = 'TIMEOUT';
      reject(err);
    });
  });
}

function normalizeYgoSetCodeToEn(rawQuery) {
  const m = /^([A-Z0-9]{2,6})-(IT|DE|FR|ES|SP|PT|EN)?([A-Z]{0,2}\d{1,4})$/i.exec(String(rawQuery || '').trim());
  if (!m) return null;
  const setCode = m[1].toUpperCase();
  const langPart = m[2] ? m[2].toUpperCase() : '';
  const collectorNumber = m[3].toUpperCase();
  return {
    setCode,
    langPart,
    collectorNumber,
    originalCode: `${setCode}-${langPart}${collectorNumber}`,
    noLangCode: `${setCode}-${collectorNumber}`,
    normalizedEnCode: `${setCode}-EN${collectorNumber}`
  };
}

function isCommonYgoRarity(rarity) {
  const r = String(rarity || '').trim().toLowerCase();
  return !r || r === 'common' || r === 'short print' || r === 'super short print';
}

function resolveRiftboundPrintImageUrl(rawImageUrl, printCodeUpper) {
  const cleanRaw = String(rawImageUrl || '').replace(/^http:\/\//i, 'https://').trim();
  if (cleanRaw) return cleanRaw;
  return printCodeUpper ? `https://static.dotgg.gg/riftbound/cards/${printCodeUpper}.webp` : '';
}

const BATCH_MAX_ITEMS = 60;
const BATCH_CONCURRENCY_LIMIT = 4;
const BATCH_CODE_REGEX = /[A-Z0-9]{2,6}-[A-Z0-9]{1,8}/i;

const BATCH_ALLOWED_LANGUAGES = new Set(['IT', 'EN', 'JA', 'DE', 'FR', 'ES']);

function normalizeBatchLanguage(raw) {
  const up = String(raw || '').trim().toUpperCase();
  if (!up) return null;
  if (up === 'JP' || up === 'JPN' || up === 'JAPANESE') return 'JA';
  if (up === 'SP' || up === 'SPA' || up === 'SPANISH' || up === 'ESP') return 'ES';
  if (up === 'ITA' || up === 'ITALIAN' || up === 'ITALIANO') return 'IT';
  if (up === 'ENG' || up === 'ENGLISH' || up === 'INGLESE') return 'EN';
  return BATCH_ALLOWED_LANGUAGES.has(up) ? up : null;
}

function getDefaultBatchLanguage(_gameId, requestedDefault) {
  if (requestedDefault === null || requestedDefault === undefined) return null;
  return normalizeBatchLanguage(requestedDefault);
}

function parseBatchTagHints(tags, fallbackRarity = '') {
  let finishHint = null;
  let languageHint = null;
  let editionHint = null;
  const rarityHints = [];

  const allTags = [...tags];
  if (fallbackRarity && String(fallbackRarity).trim()) {
    allTags.push(String(fallbackRarity).trim());
  }

  for (const rawTag of allTags) {
    const t = String(rawTag || '').trim();
    if (!t) continue;
    const low = t.toLowerCase();

    if (/^(foil|holo|holographic|reverse|reverse\s*holo)$/i.test(low)) {
      finishHint = 'Foil';
      continue;
    }
    if (/^(etched|etched\s*foil)$/i.test(low)) {
      finishHint = 'Etched Foil';
      continue;
    }
    if (/^(normale|normal|non-?foil|regular)$/i.test(low)) {
      finishHint = 'Normale';
      continue;
    }
    const normLang = normalizeBatchLanguage(low);
    if (normLang) {
      languageHint = normLang;
      continue;
    }
    if (/^(1st|1st\s*ed(?:ition)?|prima\s*edizione)$/i.test(low)) {
      editionHint = '1st Edition';
      continue;
    }
    if (/^(unlimited|unl)$/i.test(low)) {
      editionHint = 'Unlimited';
      continue;
    }
    if (/^(limited|lim|limited\s*ed(?:ition)?)$/i.test(low)) {
      editionHint = 'Limited Edition';
      continue;
    }
    rarityHints.push(t);
  }

  return {
    finishHint,
    languageHint,
    editionHint,
    rarityHint: rarityHints.join(' ').trim() || null
  };
}

function extractQuantityAndClean(text) {
  let qty = 1;
  let cleaned = String(text || '').trim();

  const qtyPatterns = [
    /^(?:(\d{1,3})\s*[x*]|\*\s*(\d{1,3})|x\s*(\d{1,3}))(?=\s|$)/i,
    /(?:^|\s)(?:(\d{1,3})\s*[x*]|\*\s*(\d{1,3})|x\s*(\d{1,3}))$/i
  ];
  for (const re of qtyPatterns) {
    const m = re.exec(cleaned);
    if (m) {
      const parsed = parseInt(m[1] || m[2] || m[3], 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        qty = Math.min(99, Math.max(1, parsed));
        cleaned = (cleaned.slice(0, m.index) + ' ' + cleaned.slice(m.index + m[0].length)).trim();
      }
    }
  }
  return { quantity: qty, cleaned };
}

function parseSingleBatchEntry({ rawSegment, gameId, defaultLang, nameHint = '', rarityCol = '', trailingLangHint = null }) {
  const bracketHints = [];
  let working = String(rawSegment || '').trim().replace(/[\[\(]([^\]\)]+)[\]\)]/g, (_, inner) => {
    const val = String(inner || '').trim();
    if (val) bracketHints.push(val);
    return ' ';
  });

  // Estrai eventuali bracket hints anche da nameHint / rarityCol
  let cleanNameHint = String(nameHint || '').trim().replace(/[\[\(]([^\]\)]+)[\]\)]/g, (_, inner) => {
    const val = String(inner || '').trim();
    if (val) bracketHints.push(val);
    return ' ';
  });
  let cleanRarityCol = String(rarityCol || '').trim().replace(/[\[\(]([^\]\)]+)[\]\)]/g, (_, inner) => {
    const val = String(inner || '').trim();
    if (val) bracketHints.push(val);
    return ' ';
  });

  const qMain = extractQuantityAndClean(working);
  working = qMain.cleaned;
  let quantity = qMain.quantity;

  if (quantity === 1 && cleanNameHint) {
    const qName = extractQuantityAndClean(cleanNameHint);
    if (qName.quantity !== 1) {
      quantity = qName.quantity;
      cleanNameHint = qName.cleaned;
    }
  }
  if (quantity === 1 && cleanRarityCol) {
    const qRar = extractQuantityAndClean(cleanRarityCol);
    if (qRar.quantity !== 1) {
      quantity = qRar.quantity;
      cleanRarityCol = qRar.cleaned;
    }
  }

  // Estrai eventuale token lingua standalone in coda alla singola voce (es. "SOI-034 IT", "RAD-020 EN")
  let inlineTrailingLang = trailingLangHint ? normalizeBatchLanguage(trailingLangHint) : null;
  const trailingLangMatch = /\s+(IT|EN|JA|JP|DE|FR|ES|SP)$/i.exec(working);
  if (trailingLangMatch) {
    const candidateLang = normalizeBatchLanguage(trailingLangMatch[1]);
    if (candidateLang) {
      if (!inlineTrailingLang) inlineTrailingLang = candidateLang;
      working = working.slice(0, trailingLangMatch.index).trim();
    }
  }

  if (cleanRarityCol) {
    const rarTrailingLangMatch = /(?:^|\s)(IT|EN|JA|JP|DE|FR|ES|SP)$/i.exec(cleanRarityCol);
    if (rarTrailingLangMatch) {
      const candidateLang = normalizeBatchLanguage(rarTrailingLangMatch[1]);
      if (candidateLang) {
        if (!inlineTrailingLang) inlineTrailingLang = candidateLang;
        cleanRarityCol = cleanRarityCol.slice(0, rarTrailingLangMatch.index).trim();
      }
    }
  }

  const codeMatch = BATCH_CODE_REGEX.exec(working);
  let rawCode = codeMatch ? codeMatch[0].toUpperCase() : '';
  if (!rawCode) {
    // Fallback per codici MTG/Pokemon separati da spazio tipo "IKO 250"
    const spaceCode = /\b([A-Z0-9]{2,6})\s+(\d{1,5}[A-Z★]?)\b/i.exec(working);
    if (spaceCode) {
      rawCode = `${spaceCode[1].toUpperCase()}-${spaceCode[2].toUpperCase()}`;
    } else {
      rawCode = working.trim().toUpperCase();
    }
  }

  if (!rawCode) return null;

  const { finishHint, languageHint: tagLang, editionHint, rarityHint } = parseBatchTagHints(bracketHints, cleanRarityCol);

  // Rileva lingua dal codice YGO (es. SOI-IT034 -> IT, BLGG-EN140 -> EN)
  let codeLang = null;
  if (gameId === 'yugioh') {
    const ygoLangMatch = /^[A-Z0-9]{2,6}-(IT|EN|JA|JP|DE|FR|ES|SP)[A-Z]{0,2}\d{1,4}$/i.exec(rawCode);
    if (ygoLangMatch) {
      codeLang = normalizeBatchLanguage(ygoLangMatch[1]);
    }
  }

  return {
    rawInput: String(rawSegment || '').trim(),
    rawCode,
    quantity,
    bracketHints,
    rarityHint,
    finishHint,
    languageHint: codeLang || tagLang || inlineTrailingLang || defaultLang || null,
    editionHint: editionHint || (gameId === 'yugioh' ? '1st Edition' : 'Standard'),
    nameHint: cleanNameHint || null
  };
}

function parseBatchRawText(rawText, gameId, defaultLanguage) {
  const defaultLang = getDefaultBatchLanguage(gameId, defaultLanguage);
  const lines = String(rawText || '').split(/\r?\n/);
  const entries = [];

  for (const rawLine of lines) {
    const trimmedLine = rawLine.trim();
    if (!trimmedLine) continue;

    // Supporta separatori `;` su una o più righe
    const semiSegments = trimmedLine.split(';').map((s) => s.trim()).filter(Boolean);
    for (const seg of semiSegments) {
      const cols = seg.split(',').map((c) => c.trim()).filter(Boolean);
      if (cols.length === 0) continue;

      const codeColIndices = [];
      for (let i = 0; i < cols.length; i++) {
        if (BATCH_CODE_REGEX.test(cols[i])) {
          codeColIndices.push(i);
        }
      }

      // Caso a): riga strutturata Nome, Codice, Rarità[, Lingua] (2-4 colonne con un solo codice espansione)
      if (cols.length >= 2 && cols.length <= 4 && codeColIndices.length === 1) {
        const idx = codeColIndices[0];
        const nameHint = cols.slice(0, idx).join(', ');
        const afterCodeCols = cols.slice(idx + 1);
        let trailingLangHint = null;
        if (afterCodeCols.length > 0) {
          const maybeLang = normalizeBatchLanguage(afterCodeCols[afterCodeCols.length - 1]);
          if (maybeLang) {
            trailingLangHint = maybeLang;
            afterCodeCols.pop();
          }
        }
        const rarityCol = afterCodeCols.join(', ');
        const parsed = parseSingleBatchEntry({
          rawSegment: cols[idx],
          gameId,
          defaultLang,
          nameHint,
          rarityCol,
          trailingLangHint
        });
        if (parsed) entries.push(parsed);
        continue;
      }

      // Caso b): listone di codici separati da virgola
      for (const col of cols) {
        const parsed = parseSingleBatchEntry({
          rawSegment: col,
          gameId,
          defaultLang
        });
        if (parsed) entries.push(parsed);
      }
    }
  }

  return entries;
}

async function mapWithConcurrency(items, limit, workerFn) {
  const results = new Array(items.length);
  let cursor = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await workerFn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

function buildYgoCodeCandidates(rawCode, languageHint) {
  const m = /^([A-Z0-9]{2,6})-(IT|DE|FR|ES|SP|PT|JA|JP|EN)?([A-Z]{0,2})(\d{1,4})$/i.exec(String(rawCode || '').trim());
  if (!m) {
    const norm = normalizeYgoSetCodeToEn(rawCode);
    const list = [];
    if (norm?.normalizedEnCode) list.push(norm.normalizedEnCode);
    if (norm?.noLangCode && !list.includes(norm.noLangCode)) list.push(norm.noLangCode);
    if (rawCode && !list.includes(rawCode.toUpperCase())) list.push(rawCode.toUpperCase());
    return { setCode: norm?.setCode || '', colNum: norm?.collectorNumber || '', displayCode: rawCode.toUpperCase(), lookupCodes: list };
  }
  const setCode = m[1].toUpperCase();
  const langPart = m[2] ? (normalizeBatchLanguage(m[2]) || m[2].toUpperCase()) : '';
  const alphaPrefix = m[3] ? m[3].toUpperCase() : '';
  const digits = m[4];
  const padded3 = digits.length < 3 ? digits.padStart(3, '0') : digits;
  const numPadded = `${alphaPrefix}${padded3}`;
  const numRaw = `${alphaPrefix}${digits}`;
  const effLang = langPart || normalizeBatchLanguage(languageHint) || '';

  const displayCode = effLang ? `${setCode}-${effLang}${numPadded}` : `${setCode}-${numPadded}`;
  const lookupCodes = [];
  const push = (c) => {
    if (c && !lookupCodes.includes(c)) lookupCodes.push(c);
  };
  push(`${setCode}-EN${numPadded}`);
  push(`${setCode}-IT${numPadded}`);
  push(`${setCode}-${numPadded}`);
  if (numRaw !== numPadded) {
    push(`${setCode}-EN${numRaw}`);
    push(`${setCode}-IT${numRaw}`);
    push(`${setCode}-${numRaw}`);
  }
  return { setCode, colNum: numPadded, displayCode, lookupCodes };
}

function filterCandidatesByHints(candidates, entry) {
  let filtered = candidates;
  if (entry.finishHint && filtered.length > 1) {
    const targetFin = entry.finishHint.toLowerCase();
    const byFin = filtered.filter((c) => {
      const f = String(c.finish || '').toLowerCase();
      if (targetFin === 'normale') return f === 'normale' || f === 'non-foil';
      if (targetFin === 'etched foil') return f === 'etched foil';
      return f === 'foil' || f === 'holo' || f === 'reverse holo';
    });
    if (byFin.length > 0) filtered = byFin;
  }

  if (entry.rarityHint && filtered.length > 1) {
    const qRar = entry.rarityHint.toLowerCase().trim();
    const exact = filtered.filter((c) => String(c.rarity || '').toLowerCase().trim() === qRar);
    if (exact.length > 0) {
      filtered = exact;
    } else {
      const partial = filtered.filter((c) => String(c.rarity || '').toLowerCase().includes(qRar));
      if (partial.length > 0) filtered = partial;
    }
  }
  return filtered;
}

async function resolveYgoBatchItem(entry) {
  const { setCode, colNum, displayCode, lookupCodes } = buildYgoCodeCandidates(entry.rawCode, entry.languageHint);
  let setInfo = null;
  let matchedLookupCode = '';
  for (const code of lookupCodes) {
    try {
      const res = await httpsGetJson(
        `https://db.ygoprodeck.com/api/v7/cardsetsinfo.php?setcode=${encodeURIComponent(code)}`
      );
      if (res && res.id) {
        setInfo = res;
        matchedLookupCode = code;
        break;
      }
    } catch (_) {}
  }

  if (!setInfo || !setInfo.id) {
    return [];
  }

  let ygoCard = null;
  try {
    const cardInfo = await httpsGetJson(
      `https://db.ygoprodeck.com/api/v7/cardinfo.php?id=${encodeURIComponent(String(setInfo.id))}`
    );
    ygoCard = cardInfo?.data?.[0] || null;
  } catch (_) {}

  const imgSmall = ygoCard?.card_images?.[0]?.image_url_small || '';
  const imgLarge = ygoCard?.card_images?.[0]?.image_url || imgSmall;
  const matchingSets = (Array.isArray(ygoCard?.card_sets) ? ygoCard.card_sets : []).filter((cs) => {
    const sc = String(cs.set_code || '').toUpperCase();
    return lookupCodes.includes(sc) || sc === matchedLookupCode;
  });

  const sourceSets = matchingSets.length > 0
    ? matchingSets
    : [{ set_code: matchedLookupCode, set_name: setInfo.set_name || setCode, set_rarity: setInfo.set_rarity || 'Common', set_price: setInfo.set_price }];

  const seenRarities = new Set();
  const candidates = [];
  for (const cs of sourceSets) {
    const rarity = String(cs.set_rarity || 'Common').trim();
    const rarKey = rarity.toLowerCase();
    if (seenRarities.has(rarKey)) continue;
    seenRarities.add(rarKey);

    const finish = entry.finishHint || (isCommonYgoRarity(rarity) ? 'Normale' : 'Foil');
    const rawPrice = Number(cs.set_price);
    const price = Number.isFinite(rawPrice) && rawPrice > 0 ? Number((rawPrice * 0.92).toFixed(2)) : null;

    candidates.push({
      code: displayCode,
      name: ygoCard?.name || setInfo.name,
      englishName: ygoCard?.name || setInfo.name,
      setCode: setCode || String(cs.set_code || '').split('-')[0],
      setName: cs.set_name || setInfo.set_name || setCode,
      collectorNumber: colNum,
      rarity,
      finish,
      artVariant: 'standard',
      edition: entry.editionHint || '1st Edition',
      language: entry.languageHint,
      price,
      imageUrl: imgSmall,
      imageUrlLarge: imgLarge,
      passcode: String(setInfo.id),
      externalIds: { ygoprodeckId: String(setInfo.id) }
    });
  }

  return candidates;
}

function resolveRiftboundBatchItem(entry, catalog) {
  if (!catalog || !catalog.byId) return [];
  const parts = String(entry.rawCode || '').trim().toUpperCase().split('-');
  if (parts.length < 2) return [];
  const setCode = parts[0];
  const colRaw = parts.slice(1).join('-');
  const idCandidates = riftboundDotggService.buildRiftboundIdCandidates(setCode, colRaw);

  let hit = null;
  for (const cid of idCandidates) {
    if (catalog.byId.has(cid)) {
      hit = catalog.byId.get(cid);
      break;
    }
  }
  if (!hit) return [];

  const printCodeUpper = String(hit.id || '').trim().toUpperCase();
  const idParts = printCodeUpper.split('-');
  const sCode = String(idParts[0] || setCode).toUpperCase();
  const colNum = String(idParts.slice(1).join('-') || colRaw).toUpperCase();
  const treatment = riftboundDotggService.deriveRiftboundTreatment(hit, colNum);
  const imgHttps = resolveRiftboundPrintImageUrl(hit.imageUrl, printCodeUpper);
  const finishes = riftboundDotggService.isRiftboundHigherRarity(hit.rarity)
    ? ['Foil']
    : riftboundDotggService.deriveRiftboundFinishes(hit);

  return finishes.map((fin) => {
    const rbPrice = riftboundDotggService.extractRiftboundPriceByFinish(hit, fin);
    return {
      code: printCodeUpper,
      name: hit.name,
      englishName: hit.name,
      setCode: sCode,
      setName: hit.setName || sCode,
      collectorNumber: colNum,
      rarity: hit.rarity || 'Common',
      finish: fin,
      artVariant: treatment.artVariant,
      edition: 'Standard',
      language: entry.languageHint || null,
      price: rbPrice.eurPrice > 0 ? rbPrice.eurPrice : null,
      isEstimate: Boolean(rbPrice.isEstimate),
      priceSource: rbPrice.eurPrice > 0 ? (rbPrice.isEstimate ? 'dotgg_usd_est' : 'dotgg_cm') : null,
      imageUrl: imgHttps,
      imageUrlLarge: imgHttps,
      dotggId: hit.id,
      externalIds: { dotggId: hit.id }
    };
  });
}

async function resolveMtgBatchItem(entry) {
  const m = /^([A-Za-z0-9]{2,6})[\s-]+(\d+[A-Za-z★]*)$/.exec(String(entry.rawCode || '').trim());
  if (!m) return [];
  const setLower = m[1].toLowerCase();
  const normCol = normalizeMtgCollectorNumber(m[2]);

  let sc = await fetchScryfallJson(
    `https://api.scryfall.com/cards/${encodeURIComponent(setLower)}/${encodeURIComponent(normCol.normalized)}`
  ).catch(() => null);
  if ((!sc || sc.object !== 'card') && normCol.raw && normCol.raw !== normCol.normalized) {
    sc = await fetchScryfallJson(
      `https://api.scryfall.com/cards/${encodeURIComponent(setLower)}/${encodeURIComponent(normCol.raw)}`
    ).catch(() => null);
  }
  if (!sc || sc.object !== 'card') return [];

  const imgs = extractScryfallImages(sc);
  const finishes = Array.isArray(sc.finishes) && sc.finishes.length > 0 ? sc.finishes : ['nonfoil', 'foil'];
  const treatment = deriveMtgTreatment(sc);
  const sCode = String(sc.set || setLower).toUpperCase();
  const colNum = String(sc.collector_number || normCol.normalized);
  const rarityCap = String(sc.rarity || 'rare');
  const rarityLabel = rarityCap.charAt(0).toUpperCase() + rarityCap.slice(1);

  return finishes.map((f) => {
    const finishLabel = formatMtgFinishLabel(f);
    let price = null;
    if (f === 'foil' && sc.prices?.eur_foil) price = Number(sc.prices.eur_foil);
    else if (f === 'etched' && (sc.prices?.eur_etched || sc.prices?.eur_foil)) price = Number(sc.prices.eur_etched || sc.prices.eur_foil);
    else if (sc.prices?.eur) price = Number(sc.prices.eur);

    return {
      code: `${sCode}-${colNum}`,
      name: sc.printed_name || sc.name,
      englishName: sc.name,
      setCode: sCode,
      setName: sc.set_name || sCode,
      collectorNumber: colNum,
      rarity: rarityLabel,
      finish: finishLabel,
      artVariant: treatment.artVariant,
      edition: 'Standard',
      language: entry.languageHint || null,
      price: Number.isFinite(price) && price > 0 ? price : null,
      imageUrl: imgs.imageUrl,
      imageUrlLarge: imgs.imageUrlLarge,
      scryfallId: sc.id,
      externalIds: { scryfallId: sc.id }
    };
  });
}

async function resolvePokemonBatchItem(entry) {
  const m = /^([A-Za-z0-9]{2,8})[\s-]+([A-Za-z0-9]{1,8})$/.exec(String(entry.rawCode || '').trim());
  if (!m) return [];
  const setLower = m[1].toLowerCase();
  const rawNum = m[2];
  const unpadded = /^\d+$/.test(rawNum) ? String(parseInt(rawNum, 10)) : rawNum;
  const numCandidates = Array.from(new Set([rawNum, unpadded, rawNum.padStart(3, '0')]));

  let tcgCard = null;
  for (const num of numCandidates) {
    tcgCard = await httpsGetJson(
      `https://api.tcgdex.net/v2/en/cards/${encodeURIComponent(`${setLower}-${num}`)}`
    ).catch(() => null);
    if (tcgCard && tcgCard.id) break;
  }
  if (!tcgCard || !tcgCard.id) return [];

  const imgBase = String(tcgCard.image || '').replace(/^http:\/\//i, 'https://').trim();
  const imageUrl = imgBase ? `${imgBase}/low.webp` : '';
  const imageUrlLarge = imgBase ? `${imgBase}/high.webp` : '';
  const cm = tcgCard?.pricing?.cardmarket;
  const trend = Number(cm?.trend || cm?.avg || cm?.low || 0);
  const price = Number.isFinite(trend) && trend > 0 ? Number(trend.toFixed(2)) : null;

  const variants = tcgCard.variants || {};
  const availableFinishes = [];
  if (variants.normal) availableFinishes.push('Normale');
  if (variants.holo || variants.reverse) availableFinishes.push('Foil');
  if (availableFinishes.length === 0) {
    availableFinishes.push(/holo|ultra|secret|rare/i.test(tcgCard.rarity || '') ? 'Foil' : 'Normale');
  }

  return availableFinishes.map((fin) => ({
    code: `${setLower.toUpperCase()}-${String(tcgCard.localId || rawNum).toUpperCase()}`,
    name: tcgCard.name,
    englishName: tcgCard.name,
    setCode: String(tcgCard.set?.id || setLower).toUpperCase(),
    setName: tcgCard.set?.name || setLower.toUpperCase(),
    collectorNumber: String(tcgCard.localId || rawNum),
    rarity: tcgCard.rarity || 'Common',
    finish: fin,
    artVariant: 'standard',
    edition: 'Standard',
    language: entry.languageHint || null,
    price,
    imageUrl,
    imageUrlLarge,
    externalIds: { tcgdexId: tcgCard.id }
  }));
}

function searchLocalCatalogStore(store, gameId, query, limit = 25) {
  const q = String(query || '').trim().toLowerCase();
  const ygoParsed = gameId === 'yugioh' ? normalizeYgoSetCodeToEn(query) : null;
  const qEn = ygoParsed ? ygoParsed.normalizedEnCode.toLowerCase() : q;
  const concepts = Object.values(store.data.concepts || {}).filter((c) => c.gameId === gameId);
  const slotsByConcept = new Map();
  const variantsBySlot = new Map();

  for (const v of Object.values(store.data.variants || {})) {
    if (v.gameId !== gameId) continue;
    if (!variantsBySlot.has(v.slotId)) variantsBySlot.set(v.slotId, []);
    variantsBySlot.get(v.slotId).push(v);
  }

  for (const s of Object.values(store.data.expansionSlots || {})) {
    if (s.gameId !== gameId) continue;
    if (!slotsByConcept.has(s.conceptId)) slotsByConcept.set(s.conceptId, []);
    slotsByConcept.get(s.conceptId).push(s);
  }

  const results = [];
  for (const concept of concepts) {
    const slots = slotsByConcept.get(concept.conceptId) || [];
    const localizedVals = Object.values(concept.localizedNames || {}).map((x) => String(x || '').toLowerCase());
    const nameMatch =
      !q ||
      String(concept.canonicalName || '').toLowerCase().includes(q) ||
      localizedVals.some((n) => n.includes(q));

    const matchingPrints = [];
    let codeMatch = false;

    for (const slot of slots) {
      const variants = variantsBySlot.get(slot.slotId) || [];
      const setCodeLower = String(slot.setCode || '').toLowerCase();
      const colNumLower = String(slot.collectorNumber || '').toLowerCase();
      const setNameLower = String(slot.setName || '').toLowerCase();
      const slotMatches =
        !q ||
        setCodeLower.includes(q) ||
        colNumLower.includes(q) ||
        setNameLower.includes(q) ||
        (ygoParsed &&
          setCodeLower === ygoParsed.setCode.toLowerCase() &&
          colNumLower === ygoParsed.collectorNumber.toLowerCase());
      if (slotMatches && q) codeMatch = true;

      if (variants.length > 0) {
        for (const v of variants) {
          const printedCodeLower = String(v.printedCode || '').toLowerCase();
          if (q && (printedCodeLower.includes(q) || (qEn !== q && printedCodeLower.includes(qEn)))) codeMatch = true;
          const finish = v.finish || 'Normale';
          const imgSmall = String(concept.imageUrl || '').replace(/^http:\/\//i, 'https://');
          const imgLarge = String(concept.imageUrlLarge || concept.imageUrl || '').replace(/^http:\/\//i, 'https://');
          matchingPrints.push({
            printKey: v.variantId,
            gameId,
            cardName: concept.localizedNames?.it || concept.canonicalName,
            englishName: concept.canonicalName,
            setCode: slot.setCode || 'MISC',
            setName: slot.setName || slot.setCode || 'Unknown Set',
            collectorNumber: slot.collectorNumber || '001',
            printedCode: v.printedCode || `${slot.setCode || 'MISC'}-${slot.collectorNumber || '001'}`,
            printedTotal: store.data.sets?.[slot.setId]?.printedTotal || null,
            rarity: v.rarity || 'Common',
            finishes: gameId === 'mtg' ? ['nonfoil', 'foil'] : undefined,
            availableFinishes: gameId === 'mtg'
              ? ['Non-Foil', 'Foil', 'Etched Foil']
              : (finish === 'Foil' ? ['Foil', 'Normale'] : ['Normale', 'Foil']),
            defaultFinish: finish,
            availableEditions: gameId === 'yugioh' ? ['1st Edition', 'Unlimited', 'Limited Edition'] : ['Standard'],
            defaultEdition: v.edition || (gameId === 'yugioh' ? '1st Edition' : 'Standard'),
            scryfallId: v.externalIds?.scryfallId || null,
            treatmentLabel: v.artVariant && v.artVariant !== 'standard' ? v.artVariant : 'Normal',
            artVariant: v.artVariant || 'standard',
            imageUrl: imgSmall,
            imageUrlLarge: imgLarge,
            priceEur: Number(v.priceCache?.cmTrend || v.priceCache?.ctTrend || v.priceCache?.marketAvgEur || 0) || null,
            priceFoilEur: null,
            externalIds: {
              ...(v.externalIds || {})
            }
          });
        }
      } else {
        matchingPrints.push({
          printKey: slot.slotId,
          gameId,
          cardName: concept.localizedNames?.it || concept.canonicalName,
          englishName: concept.canonicalName,
          setCode: slot.setCode || 'MISC',
          setName: slot.setName || slot.setCode || 'Unknown Set',
          collectorNumber: slot.collectorNumber || '001',
          printedCode: `${slot.setCode || 'MISC'}-${slot.collectorNumber || '001'}`,
          printedTotal: store.data.sets?.[slot.setId]?.printedTotal || null,
          rarity: 'Common',
          availableFinishes: ['Normale', 'Foil'],
          defaultFinish: 'Normale',
          availableEditions: gameId === 'yugioh' ? ['1st Edition', 'Unlimited', 'Limited Edition'] : ['Standard'],
          defaultEdition: gameId === 'yugioh' ? '1st Edition' : 'Standard',
          imageUrl: concept.imageUrl || '',
          imageUrlLarge: concept.imageUrlLarge || concept.imageUrl || '',
          priceEur: Number(slot.minSlotPriceEur || 0) || null,
          priceFoilEur: null,
          externalIds: {}
        });
      }
    }

    if (nameMatch || codeMatch) {
      const cImgSmall = String(concept.imageUrl || '').replace(/^http:\/\//i, 'https://');
      const cImgLarge = String(concept.imageUrlLarge || concept.imageUrl || '').replace(/^http:\/\//i, 'https://');
      const firstPrint = matchingPrints[0] || {};
      results.push({
        id: concept.conceptId,
        gameId,
        name: concept.localizedNames?.it || concept.canonicalName,
        englishName: concept.canonicalName,
        subtitle: [concept.cardType, concept.attribute].filter(Boolean).join(' • ') || gameId.toUpperCase(),
        imageUrl: cImgSmall,
        imageUrlLarge: cImgLarge,
        ...(gameId === 'mtg' ? {
          scryfallId: firstPrint.scryfallId || null,
          setCode: firstPrint.setCode || '',
          collectorNumber: firstPrint.collectorNumber || '',
          rarity: firstPrint.rarity || '',
          finishes: firstPrint.finishes || ['nonfoil', 'foil'],
          treatmentLabel: firstPrint.treatmentLabel || 'Normal'
        } : {}),
        passcode: concept.passcode || null,
        cardType: concept.cardType || '',
        attribute: concept.attribute || '',
        hp: concept.hp ?? null,
        oracleText: concept.oracleText || '',
        prints: matchingPrints,
        printsFetchRef: null,
        source: 'backend_catalog'
      });
      if (results.length >= limit) break;
    }
  }

  return results;
}

async function searchJustTcgCatalog(ctx, gameId, query, limit = 25) {
  const key = typeof ctx.getJustTcgKey === 'function' ? ctx.getJustTcgKey() : '';
  if (!key) return { items: [], skipped: 'NO_KEY' };

  if (typeof ctx.loadJustTcgUsage === 'function') {
    const usage = ctx.loadJustTcgUsage();
    if (usage && usage.count >= usage.monthlyLimit) {
      return { items: [], skipped: 'QUOTA_EXCEEDED' };
    }
  }

  if (typeof ctx.recordJustTcgCall === 'function') {
    ctx.recordJustTcgCall();
  }

  const url = `https://api.justtcg.com/v1/cards?q=${encodeURIComponent(query)}&game=${encodeURIComponent(gameId)}`;
  const json = await httpsGetJson(url, {
    'x-api-key': key,
    'User-Agent': 'CardVault-TCG/2.0'
  });

  const rows = Array.isArray(json?.data) ? json.data : [];
  const grouped = new Map();

  for (const item of rows) {
    const englishName = String(item.name || '').trim();
    if (!englishName) continue;
    const groupKey = englishName.toLowerCase();

    const setName = String(item.set_name || item.set || 'Riftbound').trim();
    const setCodeRaw = String(item.set_code || item.set || setName.replace(/[^A-Za-z0-9]/g, '').slice(0, 4) || 'RFT').toUpperCase();
    const collectorNumber = String(item.number || '001').trim();
    const printedCode = collectorNumber.includes('-') ? collectorNumber.toUpperCase() : `${setCodeRaw}-${collectorNumber}`;
    const rarity = String(item.rarity || 'Common').trim();

    const variants = Array.isArray(item.variants) ? item.variants : [];
    let normalPriceUsd = null;
    let foilPriceUsd = null;
    const finishSet = new Set();

    for (const v of variants) {
      const printing = String(v.printing || '').toLowerCase();
      const p = Number(v.price || v.avgPrice || 0);
      if (printing.includes('foil')) {
        finishSet.add('Foil');
        if (p > 0 && (foilPriceUsd === null || p < foilPriceUsd)) foilPriceUsd = p;
      } else {
        finishSet.add('Normale');
        if (p > 0 && (normalPriceUsd === null || p < normalPriceUsd)) normalPriceUsd = p;
      }
    }

    const availableFinishes = finishSet.size > 0 ? Array.from(finishSet) : ['Normale', 'Foil'];
    const img = item.image_url || item.imageUrl || item.image || '';

    const printObj = {
      printKey: `justtcg__${item.id || `${setCodeRaw}_${collectorNumber}_${rarity}`}`,
      gameId,
      cardName: englishName,
      englishName,
      setCode: setCodeRaw,
      setName,
      collectorNumber,
      printedCode,
      printedTotal: null,
      rarity,
      availableFinishes,
      defaultFinish: availableFinishes[0] || 'Normale',
      availableEditions: ['Standard'],
      defaultEdition: 'Standard',
      imageUrl: img,
      imageUrlLarge: img,
      priceEur: normalPriceUsd ? Number((normalPriceUsd * 0.92).toFixed(2)) : null,
      priceFoilEur: foilPriceUsd ? Number((foilPriceUsd * 0.92).toFixed(2)) : null,
      externalIds: {
        tcgId: item.id ? String(item.id) : undefined
      }
    };

    if (!grouped.has(groupKey)) {
      grouped.set(groupKey, {
        id: `justtcg__${item.id || groupKey}`,
        gameId,
        name: englishName,
        englishName,
        subtitle: [item.type || item.card_type, rarity].filter(Boolean).join(' • ') || 'Riftbound',
        imageUrl: img,
        imageUrlLarge: img,
        passcode: null,
        cardType: item.type || item.card_type || '',
        attribute: item.domain || item.color || '',
        hp: null,
        oracleText: item.text || item.description || '',
        prints: [printObj],
        printsFetchRef: null,
        source: 'backend_catalog'
      });
    } else {
      const existing = grouped.get(groupKey);
      if (!existing.imageUrl && img) {
        existing.imageUrl = img;
        existing.imageUrlLarge = img;
      }
      existing.prints.push(printObj);
    }

    if (grouped.size >= limit) break;
  }

  return { items: Array.from(grouped.values()), skipped: null };
}

async function searchCardTraderCatalog(ctx, gameId, query, limit = 25) {
  const token = typeof ctx.getCardTraderToken === 'function' ? ctx.getCardTraderToken() : '';
  const ctGameId = typeof ctx.getCardTraderGameId === 'function' ? await ctx.getCardTraderGameId(gameId) : null;
  if (!token || !ctGameId || typeof ctx.getAllExpansions !== 'function' || typeof ctx.getExpansionBlueprints !== 'function') {
    return { items: [], skipped: 'NO_TOKEN' };
  }

  const q = String(query || '').trim().toLowerCase();
  const expansions = await ctx.getAllExpansions();
  const gameExpansions = (Array.isArray(expansions) ? expansions : []).filter((e) => e.game_id === ctGameId);
  const grouped = new Map();

  for (const exp of gameExpansions.slice(0, 12)) {
    const blueprints = await ctx.getExpansionBlueprints(exp.id);
    const setCode = String(exp.code || exp.name || 'RFT').replace(/[^A-Za-z0-9]/g, '').slice(0, 6).toUpperCase();
    for (const bp of blueprints || []) {
      const name = String(bp.name || '').trim();
      const version = String(bp.version || '').trim();
      const fixed = bp.fixed_properties || {};
      const colNum = String(fixed.collector_number || fixed.number || bp.id || '001');
      const matches =
        !q ||
        name.toLowerCase().includes(q) ||
        version.toLowerCase().includes(q) ||
        colNum.toLowerCase().includes(q) ||
        setCode.toLowerCase().includes(q);
      if (!matches) continue;

      let img = '';
      if (bp.image?.url) {
        img = bp.image.url.startsWith('/') ? `https://www.cardtrader.com${bp.image.url}` : bp.image.url;
      }
      const rarity = String(fixed.rarity || version || 'Common');
      const printObj = {
        printKey: `ct_bp_${bp.id}`,
        gameId,
        cardName: name,
        englishName: name,
        setCode,
        setName: exp.name || setCode,
        collectorNumber: colNum,
        printedCode: `${setCode}-${colNum}`,
        printedTotal: null,
        rarity,
        availableFinishes: ['Normale', 'Foil'],
        defaultFinish: 'Normale',
        availableEditions: ['Standard'],
        defaultEdition: 'Standard',
        imageUrl: img,
        imageUrlLarge: img,
        priceEur: null,
        priceFoilEur: null,
        externalIds: {
          cardtraderBlueprintId: bp.id
        }
      };

      const groupKey = name.toLowerCase();
      if (!grouped.has(groupKey)) {
        grouped.set(groupKey, {
          id: `ct__${bp.id}`,
          gameId,
          name,
          englishName: name,
          subtitle: `${exp.name || 'Riftbound'} • ${rarity}`,
          imageUrl: img,
          imageUrlLarge: img,
          passcode: null,
          cardType: '',
          attribute: '',
          hp: null,
          oracleText: '',
          prints: [printObj],
          printsFetchRef: null,
          source: 'backend_catalog'
        });
      } else {
        grouped.get(groupKey).prints.push(printObj);
      }

      if (grouped.size >= limit) break;
    }
    if (grouped.size >= limit) break;
  }

  return { items: Array.from(grouped.values()), skipped: null };
}

async function getStore(ctx) {
  if (!sharedCatalogStore) {
    sharedCatalogStore = new FourLevelCatalogStore(ctx.ROOT_DIR);
  }
  await sharedCatalogStore.ensureLoaded(ctx.getStoredPortfolio);
  return sharedCatalogStore;
}

async function hydrateGeminiKeyFromDb() {
  if (geminiKeyHydrated) return;
  geminiKeyHydrated = true;
  if (process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim()) return;
  try {
    const saved = await dbClient.getKv('gemini_api_key');
    if (typeof saved === 'string' && saved.trim()) {
      runtimeGeminiApiKey = saved.trim();
    }
  } catch (e) {}
}

function getLanIpAddresses() {
  const nets = os.networkInterfaces();
  const ips = [];
  for (const name of Object.keys(nets)) {
    // Esclude adattatori virtuali WSL / Hyper-V / Docker per evitare QR Expo irraggiungibili da Android!
    if (/wsl|hyper-v|vethernet|virtual|docker/i.test(name)) continue;
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        ips.push({ interface: name, address: net.address });
      }
    }
  }
  return ips;
}

function readJsonBody(req, maxBytes = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let body = '';
    let size = 0;
    let settled = false;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      fn(val);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        const err = new Error('Payload immagine superiore a 25MB');
        err.errorCode = 'PAYLOAD_TOO_LARGE';
        err.httpStatus = 413;
        finish(reject, err);
        req.destroy();
        return;
      }
      body += chunk;
    });
    req.on('end', () => {
      try {
        finish(resolve, body ? JSON.parse(body) : {});
      } catch (e) {
        const err = new Error('JSON non valido nel body della richiesta');
        err.errorCode = 'INVALID_JSON';
        err.httpStatus = 400;
        finish(reject, err);
      }
    });
    req.on('error', (err) => finish(reject, err));
    req.on('aborted', () => {
      const err = new Error('Upload immagine interrotto dal client');
      err.errorCode = 'REQUEST_ABORTED';
      err.httpStatus = 400;
      finish(reject, err);
    });
  });
}

function sendJson(res, statusCode, payload) {
  if (!res || res.writableEnded) return;
  let serialized;
  try {
    serialized = JSON.stringify(payload);
  } catch (serErr) {
    serialized = JSON.stringify({
      success: false,
      ok: false,
      errorCode: 'JSON_SERIALIZE_ERROR',
      code: 'JSON_SERIALIZE_ERROR',
      message: 'Errore serializzazione risposta JSON.',
      error: 'Errore serializzazione risposta JSON.',
      detail: serErr?.message || 'Circular or invalid JSON payload'
    });
    statusCode = 500;
  }
  if (res.headersSent) {
    try {
      res.end();
    } catch (_) {}
    return;
  }
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(serialized, 'utf8')
  });
  res.end(serialized);
}

function applyVariantDeltaToCards(cards, enrichedVariant, language, deltaQty, { setExactQty = null } = {}) {
  const targetGame = normalizeCanonicalGameId(enrichedVariant.gameId || 'yugioh');
  const targetVariantId = String(enrichedVariant.variantId || '').trim();
  const targetCode = String(enrichedVariant.printedCode || enrichedVariant.code || '').toUpperCase().trim();
  const targetExpansion = String(enrichedVariant.expansion || '').toLowerCase().trim();
  const targetLang = normalizeCanonicalLanguage(language, targetGame);
  const targetLangNorm = targetLang.toLowerCase();
  const targetFinish = String(enrichedVariant.finish || '').toLowerCase().trim();
  const targetRarity = String(enrichedVariant.rarity || '').toLowerCase().trim();
  const targetArtVariant = String(enrichedVariant.artVariant || 'standard').toLowerCase().trim();
  const isShrinkOrSet = deltaQty < 0 || (setExactQty !== null && setExactQty !== undefined);

  let matchIdx = -1;
  if (targetVariantId) {
    matchIdx = cards.findIndex((c) => {
      if (String(c.variantId || '').trim() !== targetVariantId) return false;
      const cLang = normalizeCanonicalLanguage(c.language, targetGame).toLowerCase();
      return cLang === targetLangNorm;
    });
    if (matchIdx < 0 && isShrinkOrSet) {
      matchIdx = cards.findIndex((c) => String(c.variantId || '').trim() === targetVariantId);
    }
  }

  if (matchIdx < 0) {
    matchIdx = cards.findIndex((c) => {
      const cCode = String(c.code || (c.expansionCode && c.collectorNumber ? `${c.expansionCode}-${c.collectorNumber}` : '')).toUpperCase().trim();
      const codeMatch = Boolean(targetCode && cCode === targetCode);
      const cLang = normalizeCanonicalLanguage(c.language, targetGame).toLowerCase();
      const langMatch = cLang === targetLangNorm;
      if (!codeMatch || !langMatch) return false;
      const expMatch = !targetExpansion || !c.expansion || String(c.expansion).toLowerCase().trim() === targetExpansion;
      if (!expMatch) return false;
      const cArt = String(c.artVariant || 'standard').toLowerCase().trim();
      if (cArt !== targetArtVariant) return false;
      if (targetFinish && c.finish) {
        return String(c.finish).toLowerCase().trim() === targetFinish;
      }
      return String(c.rarity || '').toLowerCase().trim() === targetRarity;
    });
  }

  if (matchIdx < 0 && isShrinkOrSet && targetCode) {
    matchIdx = cards.findIndex((c) => {
      const cCode = String(c.code || (c.expansionCode && c.collectorNumber ? `${c.expansionCode}-${c.collectorNumber}` : '')).toUpperCase().trim();
      const cLang = normalizeCanonicalLanguage(c.language, targetGame).toLowerCase();
      const cArt = String(c.artVariant || 'standard').toLowerCase().trim();
      return cCode === targetCode && cLang === targetLangNorm && cArt === targetArtVariant;
    });
  }

  if (setExactQty !== null && setExactQty !== undefined) {
    const exact = Math.max(0, Math.floor(Number(setExactQty) || 0));
    if (exact === 0) {
      if (matchIdx >= 0) {
        cards.splice(matchIdx, 1);
        return true;
      }
      return false;
    }
    if (matchIdx >= 0) {
      cards[matchIdx] = {
        ...cards[matchIdx],
        quantity: exact,
        ...(targetVariantId ? { variantId: targetVariantId } : {}),
        language: targetLang,
        updatedAt: new Date().toISOString()
      };
      return true;
    }
    deltaQty = exact;
  }

  if (deltaQty > 0) {
    if (matchIdx >= 0) {
      cards[matchIdx] = {
        ...cards[matchIdx],
        game: normalizeCanonicalGameId(cards[matchIdx].game || cards[matchIdx].gameId || enrichedVariant.gameId || 'yugioh'),
        quantity: (Number(cards[matchIdx].quantity) || 1) + deltaQty,
        finish: cards[matchIdx].finish || enrichedVariant.finish || 'Standard',
        artVariant: cards[matchIdx].artVariant || enrichedVariant.artVariant || 'standard',
        ...(enrichedVariant.expansionCode && !cards[matchIdx].expansionCode ? { expansionCode: enrichedVariant.expansionCode } : {}),
        ...(enrichedVariant.collectorNumber && !cards[matchIdx].collectorNumber ? { collectorNumber: enrichedVariant.collectorNumber } : {}),
        ...(enrichedVariant.variantId && !cards[matchIdx].variantId ? { variantId: enrichedVariant.variantId } : {}),
        ...(enrichedVariant.passcode && !cards[matchIdx].passcode ? { passcode: enrichedVariant.passcode } : {}),
        updatedAt: new Date().toISOString()
      };
    } else {
      const maxId = cards.reduce((m, c) => Math.max(m, Number(c.id) || 0, Number(c.num) || 0), 0) + 1;
      cards.push({
        id: maxId,
        num: maxId,
        game: normalizeCanonicalGameId(enrichedVariant.gameId || 'yugioh'),
        name: enrichedVariant.name || enrichedVariant.englishName,
        englishName: enrichedVariant.englishName || enrichedVariant.name,
        expansion: enrichedVariant.expansion || '',
        ...(enrichedVariant.expansionCode ? { expansionCode: enrichedVariant.expansionCode } : {}),
        ...(enrichedVariant.collectorNumber ? { collectorNumber: enrichedVariant.collectorNumber } : {}),
        ...(enrichedVariant.variantId ? { variantId: enrichedVariant.variantId } : {}),
        ...(enrichedVariant.passcode ? { passcode: enrichedVariant.passcode } : {}),
        code: targetCode,
        rarity: enrichedVariant.rarity || 'Rare',
        finish: enrichedVariant.finish || 'Standard',
        edition: enrichedVariant.edition || '1st Edition',
        artVariant: enrichedVariant.artVariant || 'standard',
        language: targetLang,
        condition: 'Near Mint',
        quantity: deltaQty,
        cmMin: enrichedVariant.priceCache?.cmMin || 0,
        cmTrend: enrichedVariant.priceCache?.cmTrend || 0,
        ctMin: enrichedVariant.priceCache?.ctMin || 0,
        ctTrend: enrichedVariant.priceCache?.ctTrend || 0,
        ebMin: enrichedVariant.priceCache?.cmMin || 0,
        ebTrend: enrichedVariant.priceCache?.ebTrend || enrichedVariant.priceCache?.cmTrend || 0,
        blueprintId: enrichedVariant.externalIds?.cardtraderBlueprintId || null,
        imageUrl: enrichedVariant.imageUrl || '',
        imageUrlLarge: enrichedVariant.imageUrlLarge || '',
        notes: `Catalogato via Scanner v2 (${enrichedVariant.finish || 'Standard'})`,
        updatedAt: new Date().toISOString()
      });
    }
    return true;
  }

  if (deltaQty < 0 && matchIdx >= 0) {
    const nextQ = (Number(cards[matchIdx].quantity) || 1) + deltaQty;
    if (nextQ <= 0) {
      cards.splice(matchIdx, 1);
    } else {
      cards[matchIdx] = {
        ...cards[matchIdx],
        quantity: nextQ,
        updatedAt: new Date().toISOString()
      };
    }
    return true;
  }

  if (deltaQty === 0 && matchIdx >= 0) {
    if (cards[matchIdx].priceSource === 'manual') return false;
    const pc = enrichedVariant.priceCache || {};
    const nextPrice = Number(pc.marketAvgEur || pc.cmTrend || pc.ctTrend || pc.cmMin || pc.ctMin || 0);
    cards[matchIdx] = {
      ...cards[matchIdx],
      cmMin: Number(pc.cmMin) || 0,
      cmTrend: Number(pc.cmTrend) || 0,
      ctMin: Number(pc.ctMin) || 0,
      ctTrend: Number(pc.ctTrend) || 0,
      ebMin: Number(pc.cmMin) || 0,
      ebTrend: Number(pc.ebTrend || pc.cmTrend) || 0,
      marketAvgEur: nextPrice,
      price: nextPrice,
      blueprintId: enrichedVariant.externalIds?.cardtraderBlueprintId || null,
      updatedAt: new Date().toISOString()
    };
    return true;
  }

  return false;
}

/**
 * Sincronizza una modifica di UserInventory anche con il portfolio su Turso
 * per mantenere allineata la dashboard desktop esistente.
 */
async function syncVariantToLegacyStores(ctx, enrichedVariant, language, deltaQty) {
  return syncVariantsBatchToLegacyStores(ctx, [{ enrichedVariant, language, deltaQty }]);
}

async function syncVariantsBatchToLegacyStores(ctx, entries) {
  try {
    const current = ctx.getStoredPortfolio ? ctx.getStoredPortfolio() : { cards: [], wants: [] };
    const wants = Array.isArray(current.wants) ? current.wants.slice() : [];

    // Source of Truth unica: rigenera integralmente `cards` da four_level_store
    if (sharedCatalogStore && sharedCatalogStore.loaded && typeof sharedCatalogStore.toLegacyCards === 'function') {
      await sharedCatalogStore.flushSave();
      const projectedCards = sharedCatalogStore.toLegacyCards();
      const saved = await ctx.saveAllStores(projectedCards, wants, new Date().toLocaleString('it-IT'), {
        forceReplace: true,
        allowShrink: true
      });
      const tursoSynced = saved?.tursoSynced !== false;
      if (tursoSynced && typeof sharedCatalogStore.markLegacySynced === 'function') {
        await sharedCatalogStore.markLegacySynced(0, saved?.lastUpdated, saved?.lastUpdatedIso);
        await sharedCatalogStore.flushSave();
      }
      return {
        tursoSynced,
        tursoError: saved?.tursoError || null,
        lastUpdated: saved?.lastUpdated,
        lastUpdatedIso: saved?.lastUpdatedIso,
        totalCards: projectedCards.length
      };
    }

    const cards = Array.isArray(current.cards) ? current.cards.slice() : [];
    let changed = false;
    let hasShrink = false;
    for (const entry of entries || []) {
      const delta = Number(entry?.deltaQty) || 0;
      const hasExact = entry?.setExactQty !== null && entry?.setExactQty !== undefined;
      if (delta < 0 || hasExact) hasShrink = true;
      if (applyVariantDeltaToCards(cards, entry.enrichedVariant, entry.language, delta, { setExactQty: entry?.setExactQty ?? null })) {
        changed = true;
      }
    }

    if (!changed) {
      return { tursoSynced: true, skipped: true };
    }

    const saved = await ctx.saveAllStores(cards, wants, new Date().toLocaleString('it-IT'), {
      forceReplace: true,
      allowShrink: hasShrink
    });
    const tursoSynced = saved?.tursoSynced !== false;
    if (tursoSynced && sharedCatalogStore) {
      await sharedCatalogStore.markLegacySynced(0, saved?.lastUpdated, saved?.lastUpdatedIso);
      await sharedCatalogStore.flushSave();
    }
    return {
      tursoSynced,
      tursoError: saved?.tursoError || null,
      lastUpdated: saved?.lastUpdated,
      lastUpdatedIso: saved?.lastUpdatedIso
    };
  } catch (e) {
    console.error('[syncVariantToLegacyStores] Errore:', e.message);
    return { tursoSynced: false, tursoError: e.message };
  }
}

const PRICING_LOGIC_VERSION = 6;

function fallbackCanonicalizeYgoRarity(str) {
  const raw = String(str || '').trim().toLowerCase();
  if (!raw) return '';
  const modifiers = [];
  if (/\boverframe\b|\bover\s*frame\b/.test(raw)) modifiers.push('overframe');
  if (/\bstarlight\b/.test(raw)) modifiers.push('starlight');
  if (/\bquarter\s*century\b|\bqcsr\b|\b25th\b/.test(raw)) modifiers.push('quarter_century');
  if (/\bprismatic\b/.test(raw)) modifiers.push('prismatic');
  if (/\bplatinum\b/.test(raw)) modifiers.push('platinum');
  if (/\bcollector'?s?\b|\bcr\b/.test(raw)) modifiers.push('collector');
  if (/\bghost\b/.test(raw)) modifiers.push('ghost');
  if (/\bgold\b/.test(raw)) modifiers.push('gold');
  let base = '';
  if (/\bultimate\b|\butr\b/.test(raw)) base = 'ultimate';
  else if (/\bsecret\b|\bsegreta\b|\bscr\b|\bqcsr\b/.test(raw)) base = 'secret';
  else if (/\bultra\b|\bur\b/.test(raw)) base = 'ultra';
  else if (/\bsuper\b(?!\s*short)|\bsr\b/.test(raw)) base = 'super';
  else if (/\bcommon\b|\bcomune\b|\bshort\s*print\b/.test(raw)) base = 'common';
  else if (/\brare\b|\brara\b|^r$/.test(raw)) base = 'rare';
  if (modifiers.length > 0 && !base) base = 'rare';
  if (!base && modifiers.length === 0) return raw.replace(/[^a-z0-9]/g, '');
  modifiers.sort();
  return [...modifiers, base].filter(Boolean).join(':');
}

function reconcileProviderPrices({ ctTrend = 0, ctConfidence = 'none', ctEditionMatched = true, cmTrend = 0, ebTrend = 0 }) {
  let finalPrice = 0;
  let priceWarning = null;

  if (ctTrend > 0 && cmTrend > 0) {
    const ratio = Math.max(ctTrend, cmTrend) / Math.min(ctTrend, cmTrend);
    if (ctConfidence === 'low' && (ctTrend > cmTrend * 5 || ctTrend < cmTrend / 5)) {
      priceWarning = `Divergenza estrema CT (€${ctTrend}) vs CM/Est (€${cmTrend}) con confidenza low`;
      finalPrice = cmTrend;
    } else if (ratio > 3) {
      if (ctEditionMatched !== false && ctConfidence !== 'low') {
        finalPrice = ctTrend;
      } else {
        finalPrice = ctConfidence === 'low' ? cmTrend : ctTrend;
      }
      priceWarning = `Divergenza >3x tra CT (€${ctTrend}) e CM/Est (€${cmTrend})`;
    } else if (ebTrend > 0 && Math.max(ctTrend, ebTrend) / Math.min(ctTrend, ebTrend) <= 3) {
      finalPrice = Number((0.60 * ctTrend + 0.25 * cmTrend + 0.15 * ebTrend).toFixed(2));
    } else {
      finalPrice = Number((0.70 * ctTrend + 0.30 * cmTrend).toFixed(2));
    }
  } else if (ctTrend > 0) {
    finalPrice = Number(ctTrend.toFixed(2));
  } else if (cmTrend > 0) {
    finalPrice = Number(cmTrend.toFixed(2));
  } else if (ebTrend > 0) {
    finalPrice = Number(ebTrend.toFixed(2));
  }

  return { finalPrice: Number((finalPrice || 0).toFixed(2)), priceWarning };
}

function getEffectiveItemUnitPrice(it) {
  return (
    Number(it?.price) ||
    Number(it?.prices?.marketAvgEur) ||
    Number(it?.prices?.cmTrend) ||
    Number(it?.prices?.ctTrend) ||
    Number(it?.prices?.cmMin) ||
    Number(it?.prices?.ctMin) ||
    0
  );
}

async function fetchLivePriceForVariant(ctx, { gameId, concept, slot, variant, language }) {
  const result = {
    cmMin: 0,
    cmTrend: 0,
    cmIsEstimate: false,
    ctMin: 0,
    ctTrend: 0,
    ctConfidence: 'none',
    ctEditionMatched: false,
    ctFilterLevel: '',
    ctMatchedCount: 0,
    ebTrend: 0,
    blueprintId: null,
    blueprintNum: '',
    blueprintTitle: '',
    bpDebug: null,
    source: null,
    priceSource: null,
    finishFallback: null,
    scryfallId: null,
    dotggId: null,
    dotggCmPrice: 0,
    dotggCmFoilPrice: 0,
    mechanics: null,
    images: null
  };
  const engName = String(concept?.canonicalName || concept?.localizedNames?.it || '').trim();
  const printedCode = String(variant?.printedCode || '').trim().toUpperCase();
  const rarity = String(variant?.rarity || '').trim();
  const finish = String(variant?.finish || '').trim().toLowerCase();
  const canonRarity = typeof ctx.canonicalizeYgoRarity === 'function' ? ctx.canonicalizeYgoRarity : fallbackCanonicalizeYgoRarity;

  // 1. CardTrader (se token configurato, escluso MTG che usa solo Scryfall)
  if (gameId !== 'mtg' && typeof ctx.getCardTraderToken === 'function' && ctx.getCardTraderToken() && typeof ctx.fetchCardTraderPrice === 'function') {
    try {
      const ygoNorm = gameId === 'yugioh' ? normalizeYgoSetCodeToEn(printedCode) : null;
      const ctRes = await ctx.fetchCardTraderPrice({
        gameId,
        blueprintId: variant?.externalIds?.cardtraderBlueprintId || null,
        code: ygoNorm ? ygoNorm.normalizedEnCode : printedCode,
        setCode: slot?.setCode || '',
        artVariant: variant?.artVariant || 'standard',
        englishName: engName,
        name: concept?.localizedNames?.it || engName,
        expansion: slot?.setName || '',
        rarity,
        language: language || 'Italiano (ITA)',
        edition: variant?.edition || '1st Edition',
        ctMin: variant?.priceCache?.ctMin || 0,
        ctTrend: variant?.priceCache?.ctTrend || 0
      });
      if (ctRes) {
        if (ctRes.blueprintId) result.blueprintId = ctRes.blueprintId;
        if (ctRes.blueprintNum) result.blueprintNum = ctRes.blueprintNum;
        if (ctRes.blueprintTitle) result.blueprintTitle = ctRes.blueprintTitle;
        if (ctRes.filterLevel) result.ctFilterLevel = ctRes.filterLevel;
        if (ctRes.matchedListingsCount !== undefined) result.ctMatchedCount = Number(ctRes.matchedListingsCount) || 0;
        if (ctRes.bpDebug) result.bpDebug = ctRes.bpDebug;
      }
      if (
        ctRes?.success &&
        (Number(ctRes.listingsCount) > 0 || Number(ctRes.trendPrice) > 0 || Number(ctRes.minPrice) > 0)
      ) {
        if (Number(ctRes.minPrice) > 0) result.ctMin = Number(ctRes.minPrice);
        if (Number(ctRes.trendPrice) > 0) result.ctTrend = Number(ctRes.trendPrice);
        result.ctConfidence = ctRes.confidence || 'high';
        result.ctEditionMatched = ctRes.editionMatched !== false;
        result.source = 'cardtrader';
      }
    } catch (err) {
      console.error(`[CT_ERROR] code=${printedCode} msg=${err?.message || String(err)}`);
      result.bpDebug = { bpReason: 'api_error', error: err?.message || String(err) };
    }
  }

  // 2. Provider specifici per gioco
  if (gameId === 'yugioh') {
    try {
      const ygoNorm = normalizeYgoSetCodeToEn(printedCode);
      let ygoCard = null;
      if (ygoNorm) {
        const setInfo = await httpsGetJson(
          `https://db.ygoprodeck.com/api/v7/cardsetsinfo.php?setcode=${encodeURIComponent(ygoNorm.normalizedEnCode)}`
        ).catch(() => null);
        if (setInfo?.id) {
          const ci = await httpsGetJson(
            `https://db.ygoprodeck.com/api/v7/cardinfo.php?id=${encodeURIComponent(String(setInfo.id))}`
          ).catch(() => null);
          ygoCard = ci?.data?.[0] || null;
        }
      }
      if (!ygoCard && engName) {
        const ci = await httpsGetJson(
          `https://db.ygoprodeck.com/api/v7/cardinfo.php?name=${encodeURIComponent(engName)}`
        ).catch(() => null);
        ygoCard = ci?.data?.[0] || null;
      }
      if (ygoCard) {
        const sets = Array.isArray(ygoCard.card_sets) ? ygoCard.card_sets : [];
        const targetCode = ygoNorm ? ygoNorm.normalizedEnCode : printedCode;
        const targetRarityCanon = canonRarity(rarity);
        const exactMatch = sets.find((s) => {
          const sCodeNorm = normalizeYgoSetCodeToEn(String(s.set_code || '').trim().toUpperCase())?.normalizedEnCode || String(s.set_code || '').trim().toUpperCase();
          if (sCodeNorm !== targetCode) return false;
          if (!targetRarityCanon) return true;
          return canonRarity(s.set_rarity) === targetRarityCanon;
        });

        if (exactMatch) {
          const setPriceEur = Number(exactMatch.set_price) > 0 ? Number((Number(exactMatch.set_price) * 0.92).toFixed(2)) : 0;
          const cmFloor = isCommonYgoRarity(rarity) ? (Number(ygoCard.card_prices?.[0]?.cardmarket_price) || 0) : 0;
          if (setPriceEur > 0) {
            result.cmTrend = setPriceEur;
            result.cmMin = Number((setPriceEur * 0.9).toFixed(2));
            result.cmIsEstimate = true;
            result.source = result.source ? `${result.source}+ygoprodeck` : 'ygoprodeck';
          } else if (cmFloor > 0) {
            result.cmTrend = cmFloor;
            result.cmMin = cmFloor;
            result.cmIsEstimate = false;
            result.source = result.source ? `${result.source}+ygoprodeck` : 'ygoprodeck';
          }
        }
      }
    } catch (err) {
      console.error(`[CT_ERROR] code=${printedCode} msg=${err?.message || String(err)}`);
    }
  } else if (gameId === 'mtg') {
    try {
      const scryfallId = String(variant?.externalIds?.scryfallId || '').trim();
      const setCode = String(slot?.setCode || '').trim().toLowerCase();
      const rawColNum = String(slot?.collectorNumber || '').trim();
      const normCol = normalizeMtgCollectorNumber(rawColNum);
      let scry = null;
      if (scryfallId) {
        scry = await fetchScryfallJson(`https://api.scryfall.com/cards/${encodeURIComponent(scryfallId)}`);
      }
      if (!scry && setCode && normCol.normalized && setCode !== 'misc') {
        scry = await fetchScryfallJson(
          `https://api.scryfall.com/cards/${encodeURIComponent(setCode)}/${encodeURIComponent(normCol.normalized)}`
        );
        if (!scry && normCol.raw && normCol.raw !== normCol.normalized) {
          scry = await fetchScryfallJson(
            `https://api.scryfall.com/cards/${encodeURIComponent(setCode)}/${encodeURIComponent(normCol.raw)}`
          );
        }
      }
      if (!scry && engName) {
        scry = await fetchScryfallJson(`https://api.scryfall.com/cards/named?exact=${encodeURIComponent(engName)}`);
      }
      if (scry) {
        const scryPrice = extractScryfallPriceByFinish(scry, variant?.finish || finish);
        const scryPriceSource = scryPrice.isEstimate ? 'scryfall_usd_est' : 'scryfall_eur';
        result.cmTrend = scryPrice.unitPrice;
        result.cmMin = scryPrice.unitPrice;
        result.ctMin = 0;
        result.ctTrend = 0;
        result.ebTrend = 0;
        result.cmIsEstimate = scryPrice.isEstimate;
        result.finishFallback = scryPrice.finishFallback;
        result.priceSource = scryPriceSource;
        result.source = scryPriceSource;
        result.scryfallId = scry.id || scryfallId || null;
        result.mechanics = extractScryfallMechanics(scry);
        result.images = extractMtgScryfallImages(scry);
      }
    } catch (err) {
      console.error(`[CT_ERROR] code=${printedCode} msg=${err?.message || String(err)}`);
    }
  } else if (gameId === 'pokemon') {
    try {
      const setCode = String(slot?.setCode || '').trim().toLowerCase();
      const colNum = String(slot?.collectorNumber || '').trim();
      let tcgCard = null;
      if (setCode && colNum && setCode !== 'misc') {
        tcgCard = await httpsGetJson(`https://api.tcgdex.net/v2/en/cards/${encodeURIComponent(`${setCode}-${colNum}`)}`).catch(() => null);
      }
      if (!tcgCard && engName) {
        const list = await httpsGetJson(`https://api.tcgdex.net/v2/en/cards?name=${encodeURIComponent(engName)}`).catch(() => null);
        if (Array.isArray(list) && list.length > 0 && list[0]?.id) {
          tcgCard = await httpsGetJson(`https://api.tcgdex.net/v2/en/cards/${encodeURIComponent(list[0].id)}`).catch(() => null);
        }
      }
      const cm = tcgCard?.pricing?.cardmarket;
      const trend = Number(cm?.trend || cm?.avg || cm?.low || 0);
      const low = Number(cm?.low || trend || 0);
      if (trend > 0) {
        result.cmTrend = Number(trend.toFixed(2));
        if (low > 0) result.cmMin = Number(low.toFixed(2));
        result.source = result.source ? `${result.source}+tcgdex` : 'tcgdex';
      }
    } catch (err) {
      console.error(`[CT_ERROR] code=${printedCode} msg=${err?.message || String(err)}`);
    }
  } else if (gameId === 'riftbound') {
    try {
      const catalog = await riftboundDotggService.getCatalog();
      const dotggCard = riftboundDotggService.findCardByInventoryItem(
        {
          name: concept?.localizedNames?.it || '',
          englishName: engName,
          canonicalName: engName,
          code: printedCode,
          printedCode,
          setCode: slot?.setCode || '',
          rarity: variant?.rarity || '',
          artVariant: variant?.artVariant || '',
          externalIds: variant?.externalIds || {}
        },
        catalog
      );
      if (dotggCard) {
        const rbPrice = riftboundDotggService.extractRiftboundPriceByFinish(dotggCard, variant?.finish || finish);
        const rbPriceSource = rbPrice.isEstimate ? 'dotgg_usd_est' : 'dotgg_cm';
        result.dotggId = dotggCard.id || null;
        result.dotggCmPrice = Number(dotggCard.cmPrice || 0);
        result.dotggCmFoilPrice = Number(dotggCard.cmFoilPrice || 0);
        result.dotggTreatment = riftboundDotggService.deriveRiftboundTreatment(
          dotggCard,
          dotggCard.id || printedCode
        );
        if (dotggCard.imageUrl) {
          result.images = {
            imageUrl: dotggCard.imageUrl,
            imageUrlLarge: dotggCard.imageUrlLarge || dotggCard.imageUrl
          };
        }
        if (rbPrice.unitPrice > 0) {
          result.cmTrend = rbPrice.unitPrice;
          result.cmMin = rbPrice.unitPrice;
          result.cmIsEstimate = rbPrice.isEstimate;
          result.priceSource = rbPriceSource;
          result.source = result.source ? `${result.source}+${rbPriceSource}` : rbPriceSource;
        } else if (!result.source) {
          result.source = 'dotgg_meta';
        }
      }
    } catch (err) {
      console.error(`[DOTGG_ERROR] code=${printedCode} msg=${err?.message || String(err)}`);
    }
  }

  return result;
}

async function handleScannerRequest(req, res, ctx) {
  const parsedUrl = new URL(req.url, `http://localhost:${ctx.PORT || 3000}`);
  const urlPath = parsedUrl.pathname;

  if (
    !urlPath.startsWith('/api/scanner') &&
    !urlPath.startsWith('/api/arch') &&
    !urlPath.startsWith('/api/catalog') &&
    urlPath !== '/api/riftbound/cards/search'
  ) {
    return false;
  }

  const store = await getStore(ctx);
  await hydrateGeminiKeyFromDb();
  const geminiTokenFile = path.join(ctx.ROOT_DIR, '.gemini_token');

  const getSavedGeminiKey = () => {
    if (process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim()) {
      return process.env.GEMINI_API_KEY.trim();
    }
    if (runtimeGeminiApiKey) return runtimeGeminiApiKey;
    if (fs.existsSync(geminiTokenFile)) {
      try {
        const k = fs.readFileSync(geminiTokenFile, 'utf-8').trim();
        if (k) {
          runtimeGeminiApiKey = k;
          return k;
        }
      } catch (e) {}
    }
    return '';
  };

  const checkWriteAuth = () => {
    if (!ctx.authConfig || !ctx.authConfig.enabled) return true;
    const token = ctx.getBearerToken(req);
    return ctx.verifySessionToken(token);
  };

  // =========================================================
  // A. ENDPOINTS ARCHITETTURA MULTI-TCG (/api/arch/*)
  // =========================================================

  // 1. Lista Workspace Compartimenti Stagni + Dashboard Globale Valore
  if (urlPath === '/api/arch/workspaces' && req.method === 'GET') {
    const allInv = store.getEnrichedInventory(null);
    const totalGlobalValueEur = allInv.reduce(
      (sum, it) => sum + (getEffectiveItemUnitPrice(it) * (Number(it.quantity) || 0)),
      0
    );
    const totalGlobalCopies = allInv.reduce((sum, it) => sum + (Number(it.quantity) || 0), 0);

    sendJson(res, 200, {
      success: true,
      workspaces: registry.listWorkspaces(),
      globalPortfolio: {
        totalValueEur: Number(totalGlobalValueEur.toFixed(2)),
        totalCopies: totalGlobalCopies,
        distinctVariants: allInv.length
      }
    });
    return true;
  }

  // 1b. Dashboard Globale + Movers + Storico Min/Max
  if (urlPath === '/api/arch/dashboard' && req.method === 'GET') {
    const allInv = store.getEnrichedInventory(null);
    const knownGames = ['yugioh', 'mtg', 'pokemon', 'riftbound'];
    const byGameMap = new Map();
    for (const g of knownGames) {
      byGameMap.set(g, {
        gameId: g,
        totalValueEur: 0,
        totalCopies: 0,
        totalVariants: 0,
        deltaEur: 0
      });
    }

    let totalValueEur = 0;
    let totalCopies = 0;
    let totalVariants = 0;
    let lastScanMs = store.data.lastScheduledPriceScanAt ? Date.parse(store.data.lastScheduledPriceScanAt) || 0 : 0;

    const seenMoversVariants = new Set();
    const gainers = [];
    const losers = [];

    for (const it of allInv) {
      const g = normalizeCanonicalGameId(it.gameId || 'yugioh');
      if (!byGameMap.has(g)) {
        byGameMap.set(g, {
          gameId: g,
          totalValueEur: 0,
          totalCopies: 0,
          totalVariants: 0,
          deltaEur: 0
        });
      }
      const gStats = byGameMap.get(g);
      const qty = Math.max(0, Number(it.quantity) || 0);
      const unitPrice = getEffectiveItemUnitPrice(it);
      const lineValue = unitPrice * qty;
      const stats = it.priceStats || {};
      const itemDeltaEur = Number(stats.lastDeltaEur) || 0;

      gStats.totalValueEur += lineValue;
      gStats.totalCopies += qty;
      gStats.totalVariants += 1;
      gStats.deltaEur += itemDeltaEur * qty;

      totalValueEur += lineValue;
      totalCopies += qty;
      totalVariants += 1;

      const scanTs = Date.parse(stats.lastScannedAt || it.prices?.updatedAt || '') || 0;
      if (scanTs > lastScanMs) lastScanMs = scanTs;

      if (it.variantId && !seenMoversVariants.has(it.variantId) && itemDeltaEur !== 0) {
        seenMoversVariants.add(it.variantId);
        const moverEntry = {
          inventoryId: it.inventoryId,
          gameId: g,
          name: it.name || it.englishName || 'Carta',
          code: it.code || '',
          rarity: it.rarity || '',
          imageUrl: it.imageUrl || '',
          currentPrice: Number(unitPrice.toFixed(2)),
          previousPrice: Number(stats.previousEur || 0),
          lastDeltaEur: Number(itemDeltaEur.toFixed(2)),
          lastDeltaPct: Number(stats.lastDeltaPct || 0),
          minEur: Number(stats.minEur || unitPrice || 0),
          maxEur: Number(stats.maxEur || unitPrice || 0)
        };
        if (itemDeltaEur > 0) gainers.push(moverEntry);
        else losers.push(moverEntry);
      }
    }

    const sortMovers = (a, b) =>
      Math.abs(b.lastDeltaPct) - Math.abs(a.lastDeltaPct) ||
      Math.abs(b.lastDeltaEur) - Math.abs(a.lastDeltaEur);

    gainers.sort(sortMovers);
    losers.sort(sortMovers);

    const byGame = Array.from(byGameMap.values()).map((g) => ({
      gameId: g.gameId,
      totalValueEur: Number(g.totalValueEur.toFixed(2)),
      totalCopies: g.totalCopies,
      totalVariants: g.totalVariants,
      deltaEur: Number(g.deltaEur.toFixed(2))
    }));

    sendJson(res, 200, {
      success: true,
      global: {
        totalValueEur: Number(totalValueEur.toFixed(2)),
        totalCopies,
        totalVariants,
        lastPriceScanAt: lastScanMs > 0 ? new Date(lastScanMs).toISOString() : null
      },
      byGame,
      movers: {
        gainers: gainers.slice(0, 6),
        losers: losers.slice(0, 6)
      }
    });
    return true;
  }

  // 2. Inventario 4° Livello del Compartimento Attivo
  if (urlPath === '/api/arch/inventory' && req.method === 'GET') {
    const gameId = normalizeCanonicalGameId(parsedUrl.searchParams.get('gameId') || 'yugioh');
    const items = store.getEnrichedInventory(gameId);
    const compartmentValueEur = items.reduce(
      (sum, it) => sum + (getEffectiveItemUnitPrice(it) * (Number(it.quantity) || 0)),
      0
    );
    sendJson(res, 200, {
      success: true,
      gameId,
      totalValueEur: Number(compartmentValueEur.toFixed(2)),
      totalCopies: items.reduce((s, i) => s + (Number(i.quantity) || 0), 0),
      items
    });
    return true;
  }

  // 2b. Deduplica sicura one-shot dell'inventario 4° livello (con dry-run di default)
  if (urlPath === '/api/arch/inventory/dedupe' && req.method === 'POST') {
    try {
      const payload = await readJsonBody(req);
      const apply = payload.apply === true;
      if (apply && !checkWriteAuth()) {
        sendJson(res, 401, {
          success: false,
          error: 'Sessione 2FA richiesta per applicare la deduplica inventario.'
        });
        return true;
      }

      const filterGameId = payload.gameId ? normalizeCanonicalGameId(payload.gameId) : null;
      const groupsMap = new Map();

      for (const inv of Object.values(store.data.inventory || {})) {
        if (!inv || (Number(inv.quantity) || 0) <= 0) continue;
        const variant = store.data.variants[inv.variantId] || {};
        const slot = store.data.expansionSlots[inv.slotId] || {};
        const concept = store.data.concepts[inv.conceptId] || {};
        const setObj = store.data.sets[inv.setId] || {};

        const canonicalGame = normalizeCanonicalGameId(inv.gameId || variant.gameId || concept.gameId);
        if (filterGameId && canonicalGame !== filterGameId) continue;

        const nameOrConcept = String(
          concept.canonicalName || concept.localizedNames?.it || inv.name || inv.conceptId || ''
        )
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, ' ')
          .trim();
        const setOrName = String(slot.setCode || setObj.setCode || slot.setName || '').toLowerCase().trim();
        const collectorNoZeros = String(slot.collectorNumber || '')
          .toLowerCase()
          .trim()
          .replace(/^0+(?=\d)/, '');
        const canonicalLang = normalizeCanonicalLanguage(inv.language, canonicalGame);
        const canonicalFinish = canonicalGame === 'riftbound'
          ? (normalizeCanonicalFinish(variant.finish, 'riftbound', variant.rarity) || 'Normale')
          : (normalizeCanonicalFinish(variant.finish, canonicalGame, variant.rarity) || String(variant.finish || '').trim());
        const canonicalRarityOrFinish =
          canonicalGame === 'yugioh'
            ? fallbackCanonicalizeYgoRarity(variant.rarity || '') || String(variant.rarity || '').toLowerCase().trim()
            : canonicalGame === 'riftbound'
              ? canonicalFinish.toLowerCase()
              : String(variant.finish || variant.rarity || '').toLowerCase().trim();
        const artVar = String(variant.artVariant || 'standard').toLowerCase().trim() || 'standard';
        const normLang = canonicalLang.toLowerCase();
        const expectedVarId = canonicalGame === 'riftbound' && variant.slotId
          ? buildCanonicalVariantId({
              gameId: 'riftbound',
              slotId: variant.slotId,
              rarity: variant.rarity || 'Common',
              edition: variant.edition || 'Standard',
              finish: canonicalFinish,
              artVariant: artVar
            })
          : inv.variantId;
        const expectedInvId = canonicalGame === 'riftbound' && expectedVarId
          ? buildCanonicalInventoryId(expectedVarId, canonicalLang, 'riftbound')
          : inv.inventoryId;

        const key = [
          canonicalGame,
          nameOrConcept,
          setOrName,
          collectorNoZeros,
          canonicalRarityOrFinish,
          artVar,
          normLang
        ].join('|');

        if (!groupsMap.has(key)) groupsMap.set(key, []);
        groupsMap.get(key).push({
          inv,
          variant,
          slot,
          canonicalGame,
          canonicalLang,
          canonicalFinish,
          expectedVarId,
          expectedInvId
        });
      }

      const scoreRecord = ({ inv, slot, canonicalGame, expectedInvId, expectedVarId }) => {
        let score = 0;
        if (expectedInvId && inv.inventoryId === expectedInvId) score += 2000;
        if (expectedVarId && inv.variantId === expectedVarId) score += 500;
        if (String(inv.gameId || '').toLowerCase() === canonicalGame) score += 1000;
        if (slot.setCode && String(slot.setCode).toUpperCase() !== 'MISC') score += 500;
        if (slot.collectorNumber && String(slot.collectorNumber) !== '001') score += 200;
        if (inv.priceSource === 'manual') score += 50;
        const ts = inv.updatedAt ? Date.parse(inv.updatedAt) : 0;
        return { score, ts: Number.isFinite(ts) ? ts : 0 };
      };

      const groups = [];
      let removedCount = 0;
      let migratedCount = 0;
      const droppedVariantIds = new Set();
      const droppedLegacyCodes = new Set();
      const touchedSets = new Set();
      const migratedCanonicalMap = new Map();

      for (const [key, records] of groupsMap.entries()) {
        const sorted = records.slice().sort((a, b) => {
          const sa = scoreRecord(a);
          const sb = scoreRecord(b);
          if (sb.score !== sa.score) return sb.score - sa.score;
          return sb.ts - sa.ts;
        });

        const keeperEntry = sorted[0];
        const dropEntries = sorted.slice(1);
        const needsRiftboundCanonicalMigration = Boolean(
          keeperEntry.canonicalGame === 'riftbound' &&
          keeperEntry.expectedInvId &&
          (keeperEntry.inv.inventoryId !== keeperEntry.expectedInvId ||
            keeperEntry.inv.variantId !== keeperEntry.expectedVarId ||
            keeperEntry.variant.finish !== keeperEntry.canonicalFinish)
        );

        if (records.length <= 1 && !needsRiftboundCanonicalMigration) continue;

        const mergedQty = Math.max(...records.map((r) => Number(r.inv.quantity) || 0));

        const manualEntry = records.find((r) => r.inv.priceSource === 'manual' && r.inv.price !== undefined && r.inv.price !== null);
        const pricedEntry = manualEntry || records.find((r) => Number(r.inv.price) > 0);
        const finalPrice = pricedEntry ? pricedEntry.inv.price : (keeperEntry.inv.price ?? null);
        const finalPriceSource = manualEntry
          ? 'manual'
          : (pricedEntry ? (pricedEntry.inv.priceSource || null) : (keeperEntry.inv.priceSource || null));
        const roiEntry = records.find((r) => Array.isArray(r.inv.roiSignature) && r.inv.roiSignature.length > 0);

        const formatSummary = (entry) => ({
          inventoryId: entry.inv.inventoryId,
          variantId: entry.inv.variantId,
          code: entry.variant.printedCode || `${entry.slot.setCode || ''}-${entry.slot.collectorNumber || ''}`,
          qty: Number(entry.inv.quantity) || 0,
          price: entry.inv.price ?? null,
          priceSource: entry.inv.priceSource || null
        });

        if (records.length > 1) {
          groups.push({
            key,
            keep: {
              ...formatSummary(keeperEntry),
              inventoryId: keeperEntry.expectedInvId || keeperEntry.inv.inventoryId,
              variantId: keeperEntry.expectedVarId || keeperEntry.inv.variantId,
              qty: mergedQty,
              price: finalPrice,
              priceSource: finalPriceSource
            },
            drop: dropEntries.map(formatSummary)
          });
          removedCount += dropEntries.length;
        }

        if (apply) {
          const oldKeeperInvId = keeperEntry.inv.inventoryId;
          const oldKeeperVarId = keeperEntry.inv.variantId;
          const targetVarId = keeperEntry.expectedVarId || oldKeeperVarId;
          const targetInvId = keeperEntry.expectedInvId || oldKeeperInvId;

          if (targetVarId && targetVarId !== oldKeeperVarId) {
            const baseVar = store.data.variants[oldKeeperVarId] || keeperEntry.variant || {};
            if (!store.data.variants[targetVarId]) {
              store.data.variants[targetVarId] = {
                ...baseVar,
                variantId: targetVarId,
                finish: keeperEntry.canonicalFinish || baseVar.finish
              };
            } else if (keeperEntry.canonicalFinish && store.data.variants[targetVarId].finish !== keeperEntry.canonicalFinish) {
              store.data.variants[targetVarId].finish = keeperEntry.canonicalFinish;
            }
            store._dirty.variants.add(targetVarId);
            droppedVariantIds.add(oldKeeperVarId);
          } else if (keeperEntry.canonicalFinish && store.data.variants[targetVarId] && store.data.variants[targetVarId].finish !== keeperEntry.canonicalFinish) {
            store.data.variants[targetVarId].finish = keeperEntry.canonicalFinish;
            store._dirty.variants.add(targetVarId);
          }

          const updatedKeeper = {
            ...keeperEntry.inv,
            inventoryId: targetInvId,
            variantId: targetVarId,
            gameId: keeperEntry.canonicalGame,
            language: keeperEntry.canonicalLang || keeperEntry.inv.language,
            quantity: mergedQty,
            ...(finalPrice !== null && finalPrice !== undefined ? { price: finalPrice } : {}),
            ...(finalPriceSource ? { priceSource: finalPriceSource } : {}),
            ...(roiEntry && !keeperEntry.inv.roiSignature ? { roiSignature: roiEntry.inv.roiSignature } : {}),
            updatedAt: new Date().toISOString()
          };

          if (targetInvId !== oldKeeperInvId) {
            delete store.data.inventory[oldKeeperInvId];
            store._dirty.deletedInventory.add(oldKeeperInvId);
            store._dirty.inventory.delete(oldKeeperInvId);
            migratedCount += 1;
          } else if (needsRiftboundCanonicalMigration) {
            migratedCount += 1;
          }

          store.data.inventory[targetInvId] = updatedKeeper;
          store._dirty.inventory.add(targetInvId);
          store._dirty.deletedInventory.delete(targetInvId);
          if (updatedKeeper.setId) touchedSets.add(updatedKeeper.setId);

          migratedCanonicalMap.set(oldKeeperVarId, {
            variantId: targetVarId,
            finish: keeperEntry.canonicalFinish,
            language: updatedKeeper.language,
            quantity: mergedQty
          });
          migratedCanonicalMap.set(targetVarId, {
            variantId: targetVarId,
            finish: keeperEntry.canonicalFinish,
            language: updatedKeeper.language,
            quantity: mergedQty
          });

          for (const d of dropEntries) {
            delete store.data.inventory[d.inv.inventoryId];
            store._dirty.deletedInventory.add(d.inv.inventoryId);
            store._dirty.inventory.delete(d.inv.inventoryId);
            if (d.inv.setId) touchedSets.add(d.inv.setId);
            if (d.inv.variantId && d.inv.variantId !== targetVarId) {
              droppedVariantIds.add(d.inv.variantId);
            }
            if (d.variant.printedCode) {
              droppedLegacyCodes.add(`${d.inv.inventoryId}`);
            }
          }
        }
      }

      if (apply && (removedCount > 0 || migratedCount > 0)) {
        const referencedVariants = new Set(
          Object.values(store.data.inventory || {}).map((inv) => inv.variantId).filter(Boolean)
        );
        for (const vid of droppedVariantIds) {
          if (!referencedVariants.has(vid) && store.data.variants[vid]) {
            delete store.data.variants[vid];
          }
        }

        for (const setId of touchedSets) {
          if (store.data.sets[setId]) {
            store.recomputeSetProgress(setId);
            store._dirty.expansionProgress.add(setId);
          }
        }

        if (ctx.getStoredPortfolio && ctx.saveAllStores) {
          const current = ctx.getStoredPortfolio();
          const legacyCards = Array.isArray(current.cards) ? current.cards.slice() : [];
          const wants = Array.isArray(current.wants) ? current.wants.slice() : [];
          const dropVarSet = droppedVariantIds;
          const keptLegacy = [];
          const seenLegacyKeys = new Set();

          for (const c of legacyCards) {
            const cGame = normalizeCanonicalGameId(c.game || c.gameId || 'yugioh');
            if (filterGameId && cGame !== filterGameId) {
              keptLegacy.push(c);
              continue;
            }
            const migratedInfo = c.variantId ? migratedCanonicalMap.get(c.variantId) : null;
            if (c.variantId && dropVarSet.has(c.variantId) && !migratedInfo) {
              continue;
            }
            const effFinish = migratedInfo?.finish
              || (cGame === 'riftbound'
                ? (normalizeCanonicalFinish(c.finish, 'riftbound', c.rarity) || 'Normale')
                : String(c.finish || c.rarity || '').trim());
            const effLang = migratedInfo?.language || normalizeCanonicalLanguage(c.language, cGame);
            const effVarId = migratedInfo?.variantId || c.variantId;
            const lKey = [
              cGame,
              String(c.englishName || c.name || '').toLowerCase().trim(),
              String(c.expansionCode || c.code || '').toLowerCase().trim(),
              String(c.collectorNumber || '').toLowerCase().trim().replace(/^0+(?=\d)/, ''),
              String(effFinish || c.rarity || '').toLowerCase().trim(),
              String(c.artVariant || 'standard').toLowerCase().trim(),
              effLang.toLowerCase()
            ].join('|');
            if (seenLegacyKeys.has(lKey)) {
              continue;
            }
            seenLegacyKeys.add(lKey);
            keptLegacy.push({
              ...c,
              game: cGame,
              ...(effVarId ? { variantId: effVarId } : {}),
              ...(effFinish ? { finish: effFinish } : {}),
              language: effLang,
              ...(migratedInfo ? { quantity: migratedInfo.quantity } : {})
            });
          }

          const saved = await ctx.saveAllStores(keptLegacy, wants, new Date().toLocaleString('it-IT'), {
            forceReplace: true,
            allowShrink: true
          });
          if (saved?.tursoSynced !== false) {
            await store.markLegacySynced(0, saved?.lastUpdated, saved?.lastUpdatedIso);
          }
        }

        await store.save();
        await store.flushSave();
        await syncVariantsBatchToLegacyStores(ctx, []);
      }

      sendJson(res, 200, {
        success: true,
        apply,
        totalGroupsWithDuplicates: groups.length,
        removedCount,
        migratedCount,
        groups
      });
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  // Endpoint rapido per impostare esattamente la quantità di una voce (0 = elimina riga) con flush immediato + sync legacy
  if (urlPath === '/api/arch/inventory/set-quantity' && req.method === 'PATCH') {
    if (!checkWriteAuth()) {
      sendJson(res, 401, {
        success: false,
        error: 'Sessione 2FA richiesta per modificare le quantità.'
      });
      return true;
    }
    try {
      const payload = await readJsonBody(req);
      const { gameId = 'yugioh', inventoryId = null, id = null, key = null, variantId = null, language = null, quantity } = payload || {};
      const parsedQty = Number(quantity);
      if (!Number.isFinite(parsedQty) || parsedQty < 0) {
        sendJson(res, 400, { success: false, error: 'Quantità non valida (richiesto numero >= 0).' });
        return true;
      }
      if (!inventoryId && !id && !key && !variantId) {
        sendJson(res, 400, { success: false, error: 'inventoryId o variantId obbligatorio.' });
        return true;
      }

      const nextQty = Math.max(0, Math.floor(parsedQty));
      const canonicalGameId = normalizeCanonicalGameId(gameId);
      const existingInv = store.findInventoryItem({
        inventoryId,
        id,
        key,
        variantId,
        language,
        gameId: canonicalGameId
      });

      if (existingInv) {
        const oldQty = Number(existingInv.quantity) || 0;
        const deltaQty = nextQty - oldQty;
        const commitRes = store.setDirectInventoryQuantity(existingInv, nextQty);
        const storeFlush = await store.flushSave();
        const storeOk = storeFlush?.ok !== false;

        const concept = store.data.concepts[existingInv.conceptId] || {};
        const slot = store.data.expansionSlots[existingInv.slotId] || {};
        const catVariant = store.data.variants[existingInv.variantId] || {};
        const legacySync = await syncVariantsBatchToLegacyStores(ctx, [
          {
            enrichedVariant: {
              ...catVariant,
              gameId: normalizeCanonicalGameId(existingInv.gameId || catVariant.gameId || canonicalGameId),
              printedCode: catVariant.printedCode || existingInv.code || '',
              expansionCode: slot.setCode || '',
              collectorNumber: slot.collectorNumber || '',
              passcode: concept.passcode || '',
              rarity: catVariant.rarity || existingInv.rarity || 'Common',
              finish: catVariant.finish || existingInv.finish || 'Standard',
              edition: catVariant.edition || existingInv.edition || 'Standard',
              name: concept.localizedNames?.it || concept.canonicalName || existingInv.name || '',
              englishName: concept.canonicalName || existingInv.englishName || '',
              expansion: slot.setName || existingInv.expansion || '',
              imageUrl: concept.imageUrl || existingInv.imageUrl || '',
              imageUrlLarge: concept.imageUrlLarge || existingInv.imageUrlLarge || ''
            },
            language: existingInv.language || language,
            deltaQty,
            setExactQty: nextQty
          }
        ]);

        if (existingInv.gameId) {
          metaDeckRepository.invalidateRankingCache(existingInv.gameId);
        }

        sendJson(res, 200, {
          success: true,
          tursoSynced: Boolean(storeOk && legacySync.tursoSynced),
          ...(legacySync.tursoError ? { tursoError: legacySync.tursoError } : {}),
          quantity: nextQty,
          deleted: nextQty === 0,
          ...commitRes
        });
        return true;
      }

      // Fallback su legacy cards se non presente in store.data.inventory
      if (ctx.getStoredPortfolio && ctx.saveAllStores) {
        const current = ctx.getStoredPortfolio();
        const cards = Array.isArray(current.cards) ? current.cards.slice() : [];
        const wants = Array.isArray(current.wants) ? current.wants.slice() : [];
        const targetId = inventoryId || id || key;
        const matchIdx = cards.findIndex((c) =>
          (targetId && (String(c.id) === String(targetId) || c.inventoryId === targetId || c.key === targetId)) ||
          (variantId && c.variantId === variantId)
        );
        if (matchIdx >= 0) {
          if (nextQty === 0) {
            cards.splice(matchIdx, 1);
          } else {
            cards[matchIdx] = {
              ...cards[matchIdx],
              quantity: nextQty,
              updatedAt: new Date().toISOString()
            };
          }
          const saved = await ctx.saveAllStores(cards, wants, new Date().toLocaleString('it-IT'), {
            forceReplace: true,
            allowShrink: true
          });
          const tursoSynced = saved?.tursoSynced !== false;
          if (tursoSynced && typeof store.markLegacySynced === 'function') {
            await store.markLegacySynced(0, saved?.lastUpdated, saved?.lastUpdatedIso);
            await store.flushSave();
          }
          sendJson(res, 200, {
            success: true,
            tursoSynced,
            ...(saved?.tursoError ? { tursoError: saved.tursoError } : {}),
            quantity: nextQty,
            deleted: nextQty === 0
          });
          return true;
        }
      }

      sendJson(res, 404, { success: false, error: 'Carta non trovata nell\'inventario utente.' });
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  // Endpoint di pulizia/allineamento esplicito: sovrascrive lo store legacy `cards` su Turso da four_level_store
  if (urlPath === '/api/arch/inventory/sync-legacy-from-arch' && req.method === 'POST') {
    if (!checkWriteAuth()) {
      sendJson(res, 401, {
        success: false,
        error: 'Sessione 2FA richiesta per riallineare lo store legacy.'
      });
      return true;
    }
    try {
      await store.flushSave();
      const syncRes = await syncVariantsBatchToLegacyStores(ctx, []);
      const projected = typeof store.toLegacyCards === 'function' ? store.toLegacyCards() : [];
      const byGame = {};
      for (const c of projected) {
        const g = normalizeCanonicalGameId(c.game || 'yugioh');
        byGame[g] = (byGame[g] || 0) + 1;
      }
      sendJson(res, 200, {
        success: true,
        tursoSynced: Boolean(syncRes?.tursoSynced),
        ...(syncRes?.tursoError ? { tursoError: syncRes.tursoError } : {}),
        totalCards: projected.length,
        byGame
      });
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  // Helper condiviso per refresh prezzi (usato da refresh-prices e scheduled-price-scan)
  const runPriceRefreshForGame = async ({
    gameId,
    limit = 15,
    force = false,
    queryStr = '',
    targetCodes = null,
    offset = 0,
    hasOffset = false,
    budgetMs = 18000,
    skipSave = false
  }) => {
    const deadlineMs = Date.now() + budgetMs;
    const invItems = store.getEnrichedInventory(gameId);
    const isManualProtected = (it, variant) =>
      it?.priceSource === 'manual' ||
      it?.prices?.priceSource === 'manual' ||
      variant?.priceCache?.priceSource === 'manual';

    const matchesFilter = (it, variant) => {
      const concept = store.data.concepts[variant.conceptId] || {};
      const slot = store.data.expansionSlots[variant.slotId] || {};
      const vCode = String(variant.printedCode || '').trim().toUpperCase();
      if (targetCodes && targetCodes.size > 0 && !targetCodes.has(vCode)) {
        return false;
      }
      if (queryStr) {
        const haystacks = [
          vCode,
          String(slot.setCode || ''),
          String(concept.localizedNames?.it || it.name || ''),
          String(concept.canonicalName || it.englishName || '')
        ].map((s) => s.toLowerCase());
        if (!haystacks.some((h) => h.includes(queryStr))) {
          return false;
        }
      }
      return true;
    };

    const seenVariants = new Set();
    const candidates = [];
    const allNonManual = [];
    let skippedManual = 0;

    for (const it of invItems) {
      if (!it.variantId || seenVariants.has(it.variantId)) continue;
      seenVariants.add(it.variantId);
      const variant = store.data.variants[it.variantId];
      if (!variant) continue;
      if (!matchesFilter(it, variant)) continue;
      if (isManualProtected(it, variant)) {
        skippedManual++;
        continue;
      }
      const expired = !variant.priceCache?.ttlExpiresAt || variant.priceCache.ttlExpiresAt <= Date.now();
      const staleVersion = (Number(variant.priceCache?.pricingVersion) || 1) < PRICING_LOGIC_VERSION;
      const hasNoPrice = getEffectiveItemUnitPrice(it) <= 0;
      const entry = { it, variant, staleVersion };
      allNonManual.push(entry);
      if (force || staleVersion || expired || hasNoPrice) {
        candidates.push(entry);
      }
    }

    const pool = candidates.length > 0 ? candidates : allNonManual;
    if (!hasOffset) {
      pool.sort((a, b) => {
        const verA = Number(a.variant.priceCache?.pricingVersion) || 0;
        const verB = Number(b.variant.priceCache?.pricingVersion) || 0;
        if (verA !== verB) return verA - verB;
        const tsA = Date.parse(a.variant.priceCache?.updatedAt || '') || 0;
        const tsB = Date.parse(b.variant.priceCache?.updatedAt || '') || 0;
        return tsA - tsB;
      });
    }

    const toProcess = pool.slice(offset, offset + limit);

    let updatedCount = 0;
    let failedCount = 0;
    let processed = 0;
    let stoppedByBudget = false;
    const processedCodes = [];
    const legacyToSync = [];
    const traceFailures = [];

    let mtgBatchById = null;
    let mtgBatchBySetCol = null;
    let mtgBatchByName = null;
    if (gameId === 'mtg' && toProcess.length > 0) {
      const batchDescriptors = toProcess.map(({ variant }) => {
        const concept = store.data.concepts[variant.conceptId] || {};
        const slot = store.data.expansionSlots[variant.slotId] || {};
        const normCol = normalizeMtgCollectorNumber(slot.collectorNumber || '');
        return {
          scryfallId: variant.externalIds?.scryfallId || null,
          set: slot.setCode || '',
          collector_number: normCol.normalized || slot.collectorNumber || '',
          name: concept.canonicalName || concept.localizedNames?.it || ''
        };
      });
      const collRes = await fetchScryfallCollection(batchDescriptors);
      mtgBatchById = new Map();
      mtgBatchBySetCol = new Map();
      mtgBatchByName = new Map();
      for (const sc of collRes.data || []) {
        if (sc.id) mtgBatchById.set(String(sc.id).toLowerCase(), sc);
        if (sc.set && sc.collector_number) {
          mtgBatchBySetCol.set(`${String(sc.set).toLowerCase()}|${String(sc.collector_number).toLowerCase()}`, sc);
        }
        if (sc.name) mtgBatchByName.set(String(sc.name).toLowerCase(), sc);
      }
    }

    for (const { it, variant, staleVersion } of toProcess) {
      if (Date.now() > deadlineMs) {
        stoppedByBudget = true;
        break;
      }
      if (isManualProtected(it, variant)) {
        skippedManual++;
        continue;
      }
      processed++;
      processedCodes.push(variant.printedCode || '');
      const concept = store.data.concepts[variant.conceptId] || {};
      const slot = store.data.expansionSlots[variant.slotId] || {};
      const isResetMode = force || staleVersion;
      const prevPrice = getEffectiveItemUnitPrice(it);

      if (gameId === 'mtg') {
        try {
          const scryId = String(variant.externalIds?.scryfallId || '').trim().toLowerCase();
          const setLower = String(slot.setCode || '').trim().toLowerCase();
          const normCol = normalizeMtgCollectorNumber(slot.collectorNumber || '');
          const rawColLower = String(slot.collectorNumber || '').trim().toLowerCase();
          const normColLower = String(normCol.normalized || '').trim().toLowerCase();
          const engNameLower = String(concept.canonicalName || concept.localizedNames?.it || '').trim().toLowerCase();

          let scry =
            (scryId && mtgBatchById?.get(scryId)) ||
            (setLower && normColLower && mtgBatchBySetCol?.get(`${setLower}|${normColLower}`)) ||
            (setLower && rawColLower && mtgBatchBySetCol?.get(`${setLower}|${rawColLower}`)) ||
            (engNameLower && mtgBatchByName?.get(engNameLower)) ||
            null;

          let liveFallback = null;
          if (!scry) {
            liveFallback = await fetchLivePriceForVariant(ctx, {
              gameId,
              concept,
              slot,
              variant,
              language: it.language
            });
          }

          if (scry || liveFallback?.source) {
            const scryPrice = scry
              ? extractScryfallPriceByFinish(scry, variant.finish)
              : {
                  unitPrice: liveFallback.cmTrend,
                  isEstimate: Boolean(liveFallback.cmIsEstimate),
                  finishFallback: liveFallback.finishFallback || null
                };
            const unitPrice = Number(scryPrice.unitPrice || 0);
            const isEstimate = Boolean(scryPrice.isEstimate);
            const finishFallback = scryPrice.finishFallback || null;
            const priceSource = isEstimate ? 'scryfall_usd_est' : 'scryfall_eur';
            const resolvedScryfallId = scry?.id || liveFallback?.scryfallId || variant.externalIds?.scryfallId || null;
            const mechanics = scry ? extractScryfallMechanics(scry) : liveFallback?.mechanics || null;
            const images = scry ? extractMtgScryfallImages(scry) : liveFallback?.images || null;

            console.log(
              `[PRICE_TRACE] gameId=mtg code=${variant.printedCode || ''} finish=${variant.finish || ''} source=${priceSource} finalPrice=${unitPrice} fallback=${finishFallback || 'none'}`
            );

            variant.priceCache = {
              cmMin: unitPrice,
              cmTrend: unitPrice,
              cmIsEstimate: isEstimate,
              ctMin: 0,
              ctTrend: 0,
              ctConfidence: 'none',
              ebTrend: 0,
              marketAvgEur: unitPrice,
              priceSource,
              ...(finishFallback ? { finishFallback } : {}),
              pricingVersion: PRICING_LOGIC_VERSION,
              updatedAt: new Date().toISOString(),
              ttlExpiresAt: Date.now() + 24 * 60 * 60 * 1000
            };
            if (unitPrice > 0) {
              store.updateVariantPriceStats(variant, unitPrice, prevPrice);
            }

            const nextExtIds = { ...(variant.externalIds || {}) };
            if (resolvedScryfallId) {
              nextExtIds.scryfallId = String(resolvedScryfallId).trim();
            }
            if (isResetMode) {
              delete nextExtIds.cardtraderBlueprintId;
            }
            variant.externalIds = nextExtIds;

            if (concept && concept.conceptId) {
              let conceptDirty = false;
              if (mechanics) {
                concept.mechanics = mechanics;
                if (!concept.oracleText && mechanics.oracleText) concept.oracleText = mechanics.oracleText;
                if (!concept.cardType && mechanics.typeLine) concept.cardType = mechanics.typeLine;
                conceptDirty = true;
              }
              if (images) {
                if (!concept.imageUrl && images.imageUrl) {
                  concept.imageUrl = images.imageUrl;
                  conceptDirty = true;
                }
                if (!concept.imageUrlLarge && images.imageUrlLarge) {
                  concept.imageUrlLarge = images.imageUrlLarge;
                  conceptDirty = true;
                }
              }
              if (conceptDirty) {
                store._dirty.concepts.add(concept.conceptId);
              }
            }

            it.price = unitPrice;
            store._dirty.variants.add(variant.variantId);
            updatedCount++;
            legacyToSync.push({
              enrichedVariant: {
                ...variant,
                name: concept.localizedNames?.it || concept.canonicalName,
                englishName: concept.canonicalName,
                expansion: slot.setName,
                imageUrl: concept.imageUrl,
                imageUrlLarge: concept.imageUrlLarge
              },
              language: it.language || 'Italiano (ITA)',
              deltaQty: 0
            });
          } else {
            console.log(
              `[PRICE_TRACE] gameId=mtg code=${variant.printedCode || ''} finish=${variant.finish || ''} source=none finalPrice=0 fallback=none`
            );
            failedCount++;
          }
        } catch (err) {
          console.error(`[SCRYFALL_ERROR] code=${variant.printedCode || ''} msg=${err?.message || String(err)}`);
          failedCount++;
        }
        continue;
      }

      try {
        const live = await fetchLivePriceForVariant(ctx, {
          gameId,
          concept,
          slot,
          variant,
          language: it.language
        });

        const prev = variant.priceCache || {};
        const nextCmMin = live.cmMin > 0 ? live.cmMin : (isResetMode ? 0 : (Number(prev.cmMin) || 0));
        const nextCmTrend = live.cmTrend > 0 ? live.cmTrend : (isResetMode ? 0 : (Number(prev.cmTrend) || 0));
        const nextCtMin = live.ctMin > 0 ? live.ctMin : (isResetMode ? 0 : (Number(prev.ctMin) || 0));
        const nextCtTrend = live.ctTrend > 0 ? live.ctTrend : (isResetMode ? 0 : (Number(prev.ctTrend) || 0));
        const nextEbTrend = live.ebTrend > 0 ? live.ebTrend : (isResetMode ? 0 : (Number(prev.ebTrend) || 0));

        const { finalPrice: nextMarketAvg, priceWarning } = reconcileProviderPrices({
          ctTrend: nextCtTrend,
          ctConfidence: live.ctConfidence || (nextCtTrend > 0 ? 'medium' : 'none'),
          ctEditionMatched: live.ctEditionMatched,
          cmTrend: nextCmTrend,
          ebTrend: nextEbTrend
        });

        const bpDebugStr = (live.bpDebug && (!live.blueprintId || (live.ctMatchedCount || 0) === 0))
          ? ` bpDebug=${JSON.stringify(live.bpDebug)}`
          : '';
        if (live.bpDebug && (!live.blueprintId || (live.ctMatchedCount || 0) === 0)) {
          traceFailures.push({
            code: variant.printedCode || '',
            rarity: variant.rarity || '',
            bpId: live.blueprintId || null,
            bpDebug: live.bpDebug
          });
        }
        if (gameId === 'riftbound') {
          console.log(
            `[PRICE_TRACE] gameId=riftbound dotggId=${live.dotggId || 'none'} finish=${variant.finish || ''} cmPrice=${live.dotggCmPrice || 0} cmFoilPrice=${live.dotggCmFoilPrice || 0} finalPrice=${nextMarketAvg} priceSource=${live.priceSource || (nextCtTrend > 0 ? 'cardtrader' : 'none')}`
          );
        } else {
          console.log(
            `[PRICE_TRACE] code=${variant.printedCode || ''} rarity="${variant.rarity || ''}" expMatched="${live.bpDebug?.expMatched || '-'}" bpId=${live.blueprintId || 'none'} bpNum="${live.blueprintNum || '-'}" bpTitle="${live.blueprintTitle || '-'}" filterLevel="${live.ctFilterLevel || '-'}" matchedCount=${live.ctMatchedCount || 0} ct=${nextCtMin}/${nextCtTrend}(${live.ctConfidence || 'none'}) cm=${nextCmTrend}${live.cmIsEstimate ? '(est)' : ''} finalPrice=${nextMarketAvg}${bpDebugStr}${priceWarning ? ` WARN="${priceWarning}"` : ''}`
          );
        }

        if (live.source || isResetMode) {
          const resolvedPriceSource =
            gameId === 'riftbound' && nextCtTrend === 0 && live.priceSource
              ? live.priceSource
              : (live.priceSource && nextCtTrend === 0 ? live.priceSource : undefined);
          variant.priceCache = {
            cmMin: nextCmMin,
            cmTrend: nextCmTrend,
            cmIsEstimate: Boolean(live.cmIsEstimate),
            ctMin: nextCtMin,
            ctTrend: nextCtTrend,
            ctConfidence: live.ctConfidence || 'none',
            ebTrend: nextEbTrend,
            marketAvgEur: nextMarketAvg,
            ...(resolvedPriceSource ? { priceSource: resolvedPriceSource } : {}),
            pricingVersion: PRICING_LOGIC_VERSION,
            ...(priceWarning ? { priceWarning } : {}),
            updatedAt: new Date().toISOString(),
            ttlExpiresAt: Date.now() + 24 * 60 * 60 * 1000
          };
          if (nextMarketAvg > 0) {
            store.updateVariantPriceStats(variant, nextMarketAvg, prevPrice);
          }
          const nextExtIds = { ...(variant.externalIds || {}) };
          if (live.blueprintId && nextCtTrend > 0) {
            nextExtIds.cardtraderBlueprintId = live.blueprintId;
          } else if (isResetMode) {
            delete nextExtIds.cardtraderBlueprintId;
          }
          if (gameId === 'riftbound' && live.dotggId) {
            nextExtIds.dotggId = live.dotggId;
          }
          variant.externalIds = nextExtIds;

          if (gameId === 'riftbound') {
            const codeHasSuffix = /-\d+[a-z]+$/i.test(String(variant.printedCode || '').trim());
            const normRar = riftboundDotggService.normalizeRiftboundRarity(variant.rarity || '').toLowerCase();
            const isSpecialRar =
              normRar === 'alternate art' ||
              normRar === 'showcase' ||
              normRar === 'overnumbered' ||
              normRar === 'signed';
            if (codeHasSuffix || isSpecialRar) {
              const alignedTreatment = riftboundDotggService.deriveRiftboundTreatment(
                { rarity: variant.rarity },
                variant.printedCode || ''
              );
              const nextAlignedArt =
                alignedTreatment?.artVariant && alignedTreatment.artVariant !== 'standard'
                  ? alignedTreatment.artVariant
                  : (live.dotggTreatment?.artVariant && live.dotggTreatment.artVariant !== 'standard'
                      ? live.dotggTreatment.artVariant
                      : 'alternate_art');
              if (nextAlignedArt && variant.artVariant !== nextAlignedArt) {
                variant.artVariant = nextAlignedArt;
              }
            }
            if (live.images?.imageUrl) {
              const nextImg = String(live.images.imageUrl).trim();
              const nextImgLarge = String(live.images.imageUrlLarge || nextImg).trim();
              variant.imageUrl = nextImg;
              variant.imageUrlLarge = nextImgLarge;
              it.imageUrl = nextImg;
              it.imageUrlLarge = nextImgLarge;
            }
          }

          it.price = nextMarketAvg;
          store._dirty.variants.add(variant.variantId);
          updatedCount++;
          legacyToSync.push({
            enrichedVariant: {
              ...variant,
              name: concept.localizedNames?.it || concept.canonicalName,
              englishName: concept.canonicalName,
              expansion: slot.setName,
              imageUrl: variant.imageUrl || slot.imageUrl || concept.imageUrl || '',
              imageUrlLarge: variant.imageUrlLarge || slot.imageUrlLarge || concept.imageUrlLarge || ''
            },
            language: it.language || 'Italiano (ITA)',
            deltaQty: 0
          });
        } else {
          failedCount++;
        }
      } catch (err) {
        console.error(`[CT_ERROR] code=${variant.printedCode || ''} msg=${err?.message || String(err)}`);
        failedCount++;
      }
      await new Promise((r) => setTimeout(r, 100));
    }

    const remaining = Math.max(0, pool.length - offset - processed);
    console.log(
      `[PRICE_BATCH_END] gameId=${gameId} total=${pool.length} processed=${processed} skippedManual=${skippedManual} stoppedByBudget=${stoppedByBudget} remaining=${remaining} codes=${JSON.stringify(processedCodes)}`
    );

    let tursoSynced = true;
    let tursoError = null;
    if (!skipSave && updatedCount > 0) {
      await store.save();
      await store.flushSave();
      if (legacyToSync.length > 0) {
        const legacyRes = await syncVariantsBatchToLegacyStores(ctx, legacyToSync);
        tursoSynced = legacyRes.tursoSynced !== false;
        tursoError = legacyRes.tursoError || null;
      }
    }

    return {
      gameId,
      total: pool.length,
      processed,
      skippedManual,
      stoppedByBudget,
      remaining,
      codes: processedCodes,
      traceFailures,
      updatedCount,
      failedCount,
      remainingCount: remaining,
      tursoSynced,
      tursoError,
      legacyToSync
    };
  };

  // 2a. Refresh reale quotazioni prezzi per il compartimento attivo (batching + rate-limit sicuro per Render Free)
  if (urlPath === '/api/arch/inventory/refresh-prices' && req.method === 'POST') {
    try {
      const payload = await readJsonBody(req).catch(() => ({}));
      const gameId = normalizeCanonicalGameId(payload.gameId || parsedUrl.searchParams.get('gameId') || 'yugioh');
      const batchLimit = Math.min(25, Math.max(1, parseInt(payload.limit, 10) || 15));
      const force = Boolean(payload.force);
      const queryStr = String(payload.query || '').trim().toLowerCase();
      const targetCodes = Array.isArray(payload.codes)
        ? new Set(payload.codes.map((c) => String(c || '').trim().toUpperCase()).filter(Boolean))
        : null;
      const hasOffset = payload.offset !== undefined && payload.offset !== null && payload.offset !== '';
      const offset = hasOffset ? Math.max(0, parseInt(payload.offset, 10) || 0) : 0;

      const resBatch = await runPriceRefreshForGame({
        gameId,
        limit: batchLimit,
        force,
        queryStr,
        targetCodes,
        offset,
        hasOffset,
        budgetMs: 18000,
        skipSave: false
      });

      const refreshedItems = store.getEnrichedInventory(gameId);
      const compartmentValueEur = refreshedItems.reduce(
        (sum, it) => sum + (getEffectiveItemUnitPrice(it) * (Number(it.quantity) || 0)),
        0
      );

      sendJson(res, 200, {
        success: true,
        gameId,
        total: resBatch.total,
        processed: resBatch.processed,
        skippedManual: resBatch.skippedManual,
        stoppedByBudget: resBatch.stoppedByBudget,
        remaining: resBatch.remaining,
        codes: resBatch.codes,
        traceFailures: resBatch.traceFailures,
        updatedCount: resBatch.updatedCount,
        failedCount: resBatch.failedCount,
        remainingCount: resBatch.remainingCount,
        tursoSynced: resBatch.tursoSynced,
        ...(resBatch.tursoError ? { tursoError: resBatch.tursoError } : {}),
        totalValueEur: Number(compartmentValueEur.toFixed(2)),
        totalCopies: refreshedItems.reduce((s, i) => s + (Number(i.quantity) || 0), 0),
        items: refreshedItems
      });
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  // 2a-bis. Scan prezzi automatico schedulato (Lunedì e Mercoledì) su tutti i giochi
  if (urlPath === '/api/arch/inventory/scheduled-price-scan' && req.method === 'POST') {
    const cronSecret = String(process.env.CRON_SECRET || '').trim();
    const headerSecret = String(req.headers['x-cron-secret'] || '').trim();
    const secretOk = Boolean(cronSecret && headerSecret === cronSecret);
    const sessionOk = ctx.authConfig?.enabled ? checkWriteAuth() : !cronSecret;
    if (!secretOk && !sessionOk) {
      sendJson(res, 401, { success: false, error: 'Non autorizzato per scheduled-price-scan.' });
      return true;
    }

    try {
      const payload = await readJsonBody(req).catch(() => ({}));
      const games = ['yugioh', 'mtg', 'pokemon', 'riftbound'];
      const perGameLimit = Math.min(100, Math.max(10, parseInt(payload.limitPerGame, 10) || 40));
      const resultsByGame = {};
      const allLegacy = [];
      let totalUpdated = 0;
      let totalFailed = 0;
      let totalSkippedManual = 0;

      for (const g of games) {
        const resG = await runPriceRefreshForGame({
          gameId: g,
          limit: perGameLimit,
          force: false,
          budgetMs: 18000,
          skipSave: true
        });
        resultsByGame[g] = {
          total: resG.total,
          processed: resG.processed,
          updatedCount: resG.updatedCount,
          failedCount: resG.failedCount,
          skippedManual: resG.skippedManual,
          remaining: resG.remaining
        };
        totalUpdated += resG.updatedCount;
        totalFailed += resG.failedCount;
        totalSkippedManual += resG.skippedManual;
        if (resG.legacyToSync?.length) {
          allLegacy.push(...resG.legacyToSync);
        }
      }

      const scanIso = new Date().toISOString();
      store.data.lastScheduledPriceScanAt = scanIso;
      store._dirty.meta = true;
      await store.save();
      const flushRes = await store.flushSave();
      let tursoSynced = flushRes?.ok !== false;
      let tursoError = flushRes?.error || null;

      if (allLegacy.length > 0) {
        const legacyRes = await syncVariantsBatchToLegacyStores(ctx, allLegacy);
        tursoSynced = Boolean(tursoSynced && legacyRes.tursoSynced !== false);
        if (legacyRes.tursoError) tursoError = legacyRes.tursoError;
      }

      sendJson(res, 200, {
        success: true,
        lastScheduledPriceScanAt: scanIso,
        totalUpdated,
        totalFailed,
        totalSkippedManual,
        resultsByGame,
        tursoSynced,
        ...(tursoError ? { tursoError } : {})
      });
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  // 2a-ter. Aggiornamento rapido variante / assegnazione deck / reset prezzo manuale
  if (urlPath === '/api/arch/inventory/update-card' && (req.method === 'PATCH' || req.method === 'POST')) {
    if (!checkWriteAuth()) {
      sendJson(res, 401, {
        success: false,
        error: 'Sessione 2FA richiesta per aggiornare la carta.'
      });
      return true;
    }
    try {
      const payload = await readJsonBody(req);
      const {
        gameId = 'yugioh',
        inventoryId = null,
        id = null,
        key = null,
        variantId = null,
        artVariant,
        deckAssignments,
        resetManualPrice = false
      } = payload || {};

      if (!inventoryId && !id && !key && !variantId) {
        sendJson(res, 400, { success: false, error: 'inventoryId o variantId obbligatorio.' });
        return true;
      }

      const canonicalGameId = normalizeCanonicalGameId(gameId);
      const existingInv = store.findInventoryItem({
        inventoryId,
        id,
        key,
        variantId,
        gameId: canonicalGameId
      });
      if (!existingInv) {
        sendJson(res, 404, { success: false, error: 'Carta non trovata nell\'inventario utente.' });
        return true;
      }

      const itemGameId = normalizeCanonicalGameId(existingInv.gameId || canonicalGameId);
      let targetInv = existingInv;
      let targetVar = store.data.variants[existingInv.variantId] || null;
      let concept = store.data.concepts[existingInv.conceptId] || {};
      let slot = store.data.expansionSlots[existingInv.slotId] || {};

      // 1. Aggiorna deckAssignments se fornito
      if (deckAssignments !== undefined) {
        targetInv.deckAssignments = store.normalizeDeckAssignments(deckAssignments, targetInv.quantity);
        targetInv.updatedAt = new Date().toISOString();
        store._dirty.inventory.add(targetInv.inventoryId);
      }

      // 2. Aggiorna artVariant (e miniatura coerente) SOLO se esplicitamente richiesto (mai su sola assegnazione deck o resetManualPrice)
      const normalizeArtForCmp = (val) => {
        const s = String(val || '').trim().toLowerCase();
        if (!s || s === 'normal') return 'standard';
        if (itemGameId !== 'mtg' && itemGameId !== 'riftbound' && s === 'alt_art') return 'extended';
        return s;
      };
      const hasExplicitArtField =
        Object.prototype.hasOwnProperty.call(payload || {}, 'artVariant') &&
        artVariant !== undefined &&
        artVariant !== null &&
        String(artVariant).trim() !== '';
      const isDeckOrResetOnly =
        (deckAssignments !== undefined || resetManualPrice) &&
        (!hasExplicitArtField ||
          normalizeArtForCmp(artVariant) === normalizeArtForCmp(targetVar?.artVariant || 'standard'));
      const hasArtChange = hasExplicitArtField && !isDeckOrResetOnly;
      const wasManualPrice = targetVar?.priceCache?.priceSource === 'manual';

      if (hasArtChange && targetVar) {
        const rawArt = String(artVariant).trim().toLowerCase();
        const nextArtVariant = (itemGameId === 'mtg' || itemGameId === 'riftbound')
          ? (rawArt && rawArt !== 'normal' ? rawArt : 'standard')
          : ((rawArt === 'extended' || rawArt === 'alt_art') ? 'extended' : 'standard');

        let nextImageUrl = targetVar.imageUrl || slot.imageUrl || concept.imageUrl || '';
        let nextImageUrlLarge = targetVar.imageUrlLarge || slot.imageUrlLarge || concept.imageUrlLarge || nextImageUrl;
        let resolvedDotggId = targetVar.externalIds?.dotggId || null;

        if (itemGameId === 'riftbound') {
          try {
            const catalog = await riftboundDotggService.getCatalog();
            const dotggCard = riftboundDotggService.findCardByInventoryItem(
              {
                name: concept.localizedNames?.it || '',
                englishName: concept.canonicalName || '',
                canonicalName: concept.canonicalName || '',
                code: targetVar.printedCode || '',
                printedCode: targetVar.printedCode || '',
                setCode: slot.setCode || '',
                rarity: targetVar.rarity || '',
                artVariant: nextArtVariant,
                externalIds: {}
              },
              catalog
            );
            if (dotggCard) {
              if (dotggCard.imageUrl) {
                nextImageUrl = dotggCard.imageUrl;
                nextImageUrlLarge = dotggCard.imageUrlLarge || dotggCard.imageUrl;
              }
              if (dotggCard.id) resolvedDotggId = dotggCard.id;
            }
          } catch (_) {}
        } else if (itemGameId === 'yugioh') {
          try {
            const ygoNorm = normalizeYgoSetCodeToEn(targetVar.printedCode || '');
            let ygoCard = null;
            if (concept.passcode) {
              const ci = await httpsGetJson(
                `https://db.ygoprodeck.com/api/v7/cardinfo.php?id=${encodeURIComponent(String(concept.passcode))}`
              ).catch(() => null);
              ygoCard = ci?.data?.[0] || null;
            }
            if (!ygoCard && ygoNorm) {
              const setInfo = await httpsGetJson(
                `https://db.ygoprodeck.com/api/v7/cardsetsinfo.php?setcode=${encodeURIComponent(ygoNorm.normalizedEnCode)}`
              ).catch(() => null);
              if (setInfo?.id) {
                const ci = await httpsGetJson(
                  `https://db.ygoprodeck.com/api/v7/cardinfo.php?id=${encodeURIComponent(String(setInfo.id))}`
                ).catch(() => null);
                ygoCard = ci?.data?.[0] || null;
              }
            }
            if (!ygoCard && concept.canonicalName) {
              const ci = await httpsGetJson(
                `https://db.ygoprodeck.com/api/v7/cardinfo.php?name=${encodeURIComponent(concept.canonicalName)}`
              ).catch(() => null);
              ygoCard = ci?.data?.[0] || null;
            }
            const cardImages = Array.isArray(ygoCard?.card_images) ? ygoCard.card_images : [];
            if (nextArtVariant === 'extended' && cardImages.length > 1) {
              nextImageUrl = cardImages[1].image_url_small || cardImages[1].image_url || nextImageUrl;
              nextImageUrlLarge = cardImages[1].image_url || nextImageUrl;
            } else if (nextArtVariant === 'standard' && cardImages.length > 0) {
              nextImageUrl = cardImages[0].image_url_small || cardImages[0].image_url || nextImageUrl;
              nextImageUrlLarge = cardImages[0].image_url || nextImageUrl;
            }
          } catch (_) {}
        }

        const up = store.upsertCatalogChain({
          game: itemGameId,
          name: concept.localizedNames?.it || concept.canonicalName,
          englishName: concept.canonicalName,
          passcode: concept.passcode,
          hp: concept.hp,
          expansion: slot.setName,
          expansionCode: slot.setCode,
          collectorNumber: slot.collectorNumber,
          code: targetVar.printedCode,
          rarity: targetVar.rarity,
          finish: targetVar.finish,
          edition: targetVar.edition,
          artVariant: nextArtVariant,
          imageUrl: nextImageUrl,
          imageUrlLarge: nextImageUrlLarge,
          blueprintId: targetVar.externalIds?.cardtraderBlueprintId || null,
          scryfallId: targetVar.externalIds?.scryfallId || null,
          dotggId: resolvedDotggId,
          cmMin: targetVar.priceCache?.cmMin || 0,
          cmTrend: targetVar.priceCache?.cmTrend || 0,
          ctMin: targetVar.priceCache?.ctMin || 0,
          ctTrend: targetVar.priceCache?.ctTrend || 0,
          ebTrend: targetVar.priceCache?.ebTrend || 0,
          marketAvgEur: targetVar.priceCache?.marketAvgEur || 0,
          priceSource: (resetManualPrice || wasManualPrice)
            ? undefined
            : targetVar.priceCache?.priceSource
        });

        const newVar = up.variant;
        concept = up.concept;
        slot = up.slot;

        if (itemGameId === 'riftbound' && newVar) {
          if (nextImageUrl) {
            newVar.imageUrl = nextImageUrl;
            newVar.imageUrlLarge = nextImageUrlLarge || nextImageUrl;
            store._dirty.variants.add(newVar.variantId);
          }
          if (resolvedDotggId) {
            newVar.externalIds = { ...(newVar.externalIds || {}), dotggId: resolvedDotggId };
            store._dirty.variants.add(newVar.variantId);
          }
        }

        // Se cambia solo la variante su una carta con priceSource === 'manual', rimuovi manual
        if ((resetManualPrice || wasManualPrice) && newVar.priceCache?.priceSource === 'manual') {
          delete newVar.priceCache.priceSource;
          store._dirty.variants.add(newVar.variantId);
        }

        if (newVar.variantId !== targetVar.variantId) {
          const oldInvId = targetInv.inventoryId;
          const newInvId = buildCanonicalInventoryId(newVar.variantId, targetInv.language, itemGameId);
          const preservedQty = Math.max(1, Number(targetInv.quantity) || 1);
          const preservedAssign = store.normalizeDeckAssignments(targetInv.deckAssignments, preservedQty);

          delete store.data.inventory[oldInvId];
          store._dirty.deletedInventory.add(oldInvId);
          store._dirty.inventory.delete(oldInvId);

          const existingAtTarget = store.data.inventory[newInvId];
          const mergedQty = (existingAtTarget ? Number(existingAtTarget.quantity) || 0 : 0) + preservedQty;
          const mergedAssign = store.normalizeDeckAssignments(
            [...(existingAtTarget?.deckAssignments || []), ...preservedAssign],
            mergedQty
          );

          store.data.inventory[newInvId] = {
            inventoryId: newInvId,
            gameId: itemGameId,
            setId: newVar.setId,
            slotId: newVar.slotId,
            conceptId: newVar.conceptId,
            variantId: newVar.variantId,
            language: targetInv.language,
            quantity: mergedQty,
            deckAssignments: mergedAssign,
            roiSignature: targetInv.roiSignature || existingAtTarget?.roiSignature || null,
            updatedAt: new Date().toISOString()
          };
          store._dirty.inventory.add(newInvId);
          store._dirty.deletedInventory.delete(newInvId);
          targetInv = store.data.inventory[newInvId];
        }
        targetVar = newVar;
      } else if (resetManualPrice && targetVar?.priceCache?.priceSource === 'manual') {
        delete targetVar.priceCache.priceSource;
        store._dirty.variants.add(targetVar.variantId);
      }

      await store.save();
      const flushRes = await store.flushSave();
      let tursoSynced = flushRes?.ok !== false;
      let tursoError = flushRes?.error || null;

      const legacySync = await syncVariantsBatchToLegacyStores(ctx, [
        {
          enrichedVariant: {
            ...(targetVar || {}),
            gameId: itemGameId,
            printedCode: targetVar?.printedCode || targetInv.code || '',
            expansionCode: slot.setCode || '',
            collectorNumber: slot.collectorNumber || '',
            passcode: concept.passcode || '',
            rarity: targetVar?.rarity || 'Common',
            finish: targetVar?.finish || 'Standard',
            edition: targetVar?.edition || 'Standard',
            artVariant: targetVar?.artVariant || 'standard',
            name: concept.localizedNames?.it || concept.canonicalName || '',
            englishName: concept.canonicalName || '',
            expansion: slot.setName || '',
            imageUrl: targetVar?.imageUrl || slot.imageUrl || concept.imageUrl || '',
            imageUrlLarge: targetVar?.imageUrlLarge || slot.imageUrlLarge || concept.imageUrlLarge || ''
          },
          language: targetInv.language || 'Italiano (ITA)',
          deltaQty: 0,
          setExactQty: targetInv.quantity
        }
      ]);
      tursoSynced = Boolean(tursoSynced && legacySync.tursoSynced !== false);
      if (legacySync.tursoError) tursoError = legacySync.tursoError;

      metaDeckRepository.invalidateRankingCache(itemGameId);
      const updatedItem = store.getEnrichedInventory(itemGameId).find((it) => it.inventoryId === targetInv.inventoryId) || null;

      sendJson(res, 200, {
        success: true,
        tursoSynced,
        ...(tursoError ? { tursoError } : {}),
        item: updatedItem
      });
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  // 2b. Inserimento Diretto Inventario da Ricerca Manuale (Upsert 4 Livelli + UserInventory + Legacy Sync)
  if (urlPath === '/api/arch/inventory/add' && req.method === 'POST') {
    if (!checkWriteAuth()) {
      sendJson(res, 401, {
        success: false,
        error: 'Sessione 2FA richiesta per salvare in inventario. Effettua il login nella scheda Config.'
      });
      return true;
    }

    try {
      const payload = await readJsonBody(req);
      const gameId = normalizeCanonicalGameId(payload.gameId || payload.game);
      const name = String(payload.name || payload.englishName || '').trim();
      const englishName = String(payload.englishName || payload.name || '').trim();
      const deltaQty = Math.max(1, parseInt(payload.deltaQty ?? payload.quantity ?? 1, 10) || 1);

      if (!name) {
        sendJson(res, 400, { success: false, error: 'Nome carta obbligatorio (name / englishName).' });
        return true;
      }

      const defaultEdition = gameId === 'yugioh' ? '1st Edition' : 'Standard';
      const defaultLang = gameId === 'riftbound' ? 'Inglese (EN)' : 'Italiano (ITA)';
      const language = String(payload.language || defaultLang).trim() || defaultLang;
      const languageIso = String(payload.languageIso || (/en/i.test(language) ? 'en' : 'it')).trim().toLowerCase();

      const expansionCode = String(payload.expansionCode || 'MISC').trim().toUpperCase() || 'MISC';
      const collectorNumber = String(payload.collectorNumber || '001').trim() || '001';
      const code = String(payload.code || `${expansionCode}-${collectorNumber}`).trim().toUpperCase();

      const up = store.upsertCatalogChain({
        game: gameId,
        gameId,
        name,
        englishName,
        expansionCode,
        expansion: String(payload.expansion || expansionCode).trim(),
        collectorNumber,
        code,
        rarity: (() => {
          const r = String(payload.rarity || 'Common').trim();
          return (!r || /^\d+$/.test(r)) ? 'Common' : r;
        })(),
        finish: payload.finish ? String(payload.finish).trim() : undefined,
        edition: String(payload.edition || defaultEdition).trim() || defaultEdition,
        artVariant: (gameId === 'mtg' || gameId === 'riftbound')
          ? (String(payload.artVariant || '').trim().toLowerCase() || 'standard')
          : (String(payload.artVariant || '').trim().toLowerCase() === 'extended' ? 'extended' : 'standard'),
        language,
        languageIso,
        passcode: payload.passcode || null,
        printedTotal: payload.printedTotal !== undefined && payload.printedTotal !== null ? Number(payload.printedTotal) : null,
        imageUrl: String(payload.imageUrl || '').replace(/^http:\/\//i, 'https://'),
        imageUrlLarge: String(payload.imageUrlLarge || payload.imageUrl || '').replace(/^http:\/\//i, 'https://'),
        scryfallId: payload.scryfallId || payload.externalIds?.scryfallId || null,
        dotggId: payload.dotggId || payload.externalIds?.dotggId || null,
        priceSource: payload.priceSource || undefined,
        cmIsEstimate: payload.cmIsEstimate !== undefined ? Boolean(payload.cmIsEstimate) : undefined,
        cardType: payload.cardType || '',
        attribute: payload.attribute || '',
        hp: payload.hp !== undefined && payload.hp !== null ? Number(payload.hp) : undefined,
        oracleText: payload.oracleText || '',
        cmMin: Number(payload.cmMin) || 0,
        cmTrend: Number(payload.cmTrend) || 0,
        ctMin: Number(payload.ctMin) || 0,
        ctTrend: Number(payload.ctTrend) || 0,
        ebTrend: Number(payload.ebTrend) || 0,
        ygoprodeckUrl: payload.ygoprodeckUrl || '',
        blueprintId: payload.blueprintId || payload.cardtraderBlueprintId || null,
        cardTraderUrl: payload.cardTraderUrl || ''
      });

      const commitRes = store.addOrUpdateInventory({
        variantId: up.variant.variantId,
        language,
        deltaQty,
        roiSignature: null
      });
      await store.flushSave();

      const legacySync = await syncVariantToLegacyStores(
        ctx,
        {
          ...up.variant,
          name: up.concept.localizedNames?.it || up.concept.canonicalName,
          englishName: up.concept.canonicalName,
          expansion: up.slot.setName,
          imageUrl: up.concept.imageUrl,
          imageUrlLarge: up.concept.imageUrlLarge
        },
        language,
        deltaQty
      );

      metaDeckRepository.invalidateRankingCache(gameId);
      const archetypeHint = buildLightweightArchetypeHint(store, up.concept, gameId);

      sendJson(res, 200, {
        success: true,
        tursoSynced: legacySync.tursoSynced,
        ...(legacySync.tursoError ? { tursoError: legacySync.tursoError } : {}),
        variantId: up.variant.variantId,
        ...commitRes,
        archetypeHint
      });
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  // 2b-bis. Risoluzione Massiva da Lista di Codici (Yu-Gi-Oh!, Riftbound, MTG, Pokémon)
  if (urlPath === '/api/arch/inventory/resolve-batch' && req.method === 'POST') {
    try {
      const payload = await readJsonBody(req);
      const gameId = normalizeCanonicalGameId(payload.gameId || payload.game || 'yugioh');
      const rawText = String(payload.rawText || '');
      const defaultLanguage = payload.defaultLanguage || null;

      if (!rawText.trim()) {
        sendJson(res, 400, { success: false, error: 'rawText obbligatorio.' });
        return true;
      }

      const parsedEntries = parseBatchRawText(rawText, gameId, defaultLanguage);
      if (parsedEntries.length === 0) {
        sendJson(res, 400, { success: false, error: 'Nessun codice valido rilevato nel testo.' });
        return true;
      }
      if (parsedEntries.length > BATCH_MAX_ITEMS) {
        sendJson(res, 400, {
          success: false,
          error: `Limite massimo di ${BATCH_MAX_ITEMS} voci per batch superato (rilevate ${parsedEntries.length}).`
        });
        return true;
      }

      const rbCatalog = gameId === 'riftbound' ? await riftboundDotggService.getCatalog() : null;

      const resolvedItems = await mapWithConcurrency(parsedEntries, BATCH_CONCURRENCY_LIMIT, async (entry) => {
        try {
          let rawCandidates = [];
          if (gameId === 'yugioh') {
            rawCandidates = await resolveYgoBatchItem(entry);
          } else if (gameId === 'riftbound') {
            rawCandidates = resolveRiftboundBatchItem(entry, rbCatalog);
          } else if (gameId === 'mtg') {
            rawCandidates = await resolveMtgBatchItem(entry);
          } else if (gameId === 'pokemon') {
            rawCandidates = await resolvePokemonBatchItem(entry);
          }

          const candidates = filterCandidatesByHints(rawCandidates, entry);
          const needsLanguageChoice = !entry.languageHint;
          const needsRarityChoice = candidates.length > 1;

          if (candidates.length === 0) {
            return {
              rawCode: entry.rawCode,
              quantity: entry.quantity,
              languageHint: entry.languageHint || null,
              finishHint: entry.finishHint,
              rarityHint: entry.rarityHint,
              needsLanguageChoice,
              needsRarityChoice: false,
              status: 'not_found',
              error: `Nessuna carta trovata per codice "${entry.rawCode}" (${gameId})`
            };
          }

          if (candidates.length === 1) {
            const selectedCandidate = {
              ...candidates[0],
              language: needsLanguageChoice ? null : entry.languageHint
            };
            return {
              rawCode: entry.rawCode,
              quantity: entry.quantity,
              languageHint: entry.languageHint || null,
              finishHint: entry.finishHint,
              rarityHint: entry.rarityHint,
              needsLanguageChoice,
              needsRarityChoice: false,
              status: needsLanguageChoice ? 'needs_choice' : 'ready',
              selectedCandidate
            };
          }

          return {
            rawCode: entry.rawCode,
            quantity: entry.quantity,
            languageHint: entry.languageHint || null,
            finishHint: entry.finishHint,
            rarityHint: entry.rarityHint,
            needsLanguageChoice,
            needsRarityChoice: true,
            status: 'needs_choice',
            candidates
          };
        } catch (err) {
          return {
            rawCode: entry.rawCode,
            quantity: entry.quantity,
            languageHint: entry.languageHint || null,
            finishHint: entry.finishHint,
            rarityHint: entry.rarityHint,
            needsLanguageChoice: !entry.languageHint,
            needsRarityChoice: false,
            status: 'not_found',
            error: err?.message || 'Errore durante la risoluzione del codice'
          };
        }
      });

      sendJson(res, 200, {
        success: true,
        gameId,
        total: resolvedItems.length,
        readyCount: resolvedItems.filter((i) => i.status === 'ready').length,
        needsChoiceCount: resolvedItems.filter((i) => i.status === 'needs_choice').length,
        notFoundCount: resolvedItems.filter((i) => i.status === 'not_found').length,
        items: resolvedItems
      });
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  // 2b-ter. Conferma Massiva Importazione da Lista Codici (idempotente via clientOpId + single flushSave)
  if (urlPath === '/api/arch/inventory/confirm-batch' && req.method === 'POST') {
    if (!checkWriteAuth()) {
      sendJson(res, 401, {
        success: false,
        error: 'Sessione 2FA richiesta per salvare in inventario. Effettua il login nella scheda Config.'
      });
      return true;
    }

    try {
      const payload = await readJsonBody(req);
      const gameId = normalizeCanonicalGameId(payload.gameId || payload.game || 'yugioh');
      const clientOpId = payload.clientOpId ? String(payload.clientOpId).trim() : null;
      const rawItems = Array.isArray(payload.items) ? payload.items : [];

      if (clientOpId && store.hasProcessedOpId(clientOpId)) {
        sendJson(res, 200, {
          ok: true,
          success: true,
          deduplicated: true,
          tursoSynced: true,
          clientOpId
        });
        return true;
      }

      if (rawItems.length === 0) {
        sendJson(res, 400, { success: false, error: 'Nessuna carta valida da confermare nel batch.' });
        return true;
      }

      const committedItems = [];
      const legacyEntries = [];
      let totalCopiesAdded = 0;

      for (const entry of rawItems) {
        const candidate = entry?.candidate || entry;
        if (!candidate || (!candidate.name && !candidate.englishName)) continue;

        const effectiveGame = normalizeCanonicalGameId(candidate.gameId || gameId);
        const qty = Math.min(99, Math.max(1, parseInt(entry.quantity ?? 1, 10) || 1));
        const rawLang = entry.language ?? candidate.language;
        const explicitLang = normalizeBatchLanguage(rawLang);
        if (!explicitLang) {
          sendJson(res, 400, {
            success: false,
            error: `Lingua esplicita valida obbligatoria per ogni carta confermata (${candidate.code || candidate.name || 'item'}).`
          });
          return true;
        }
        const canonicalLang = normalizeCanonicalLanguage(explicitLang, effectiveGame);
        const langIso = /en/i.test(canonicalLang) ? 'en' : 'it';

        const rawRarity = String(candidate.rarity || 'Common').trim();
        const cleanedRarity = (!rawRarity || /^\d+$/.test(rawRarity)) ? 'Common' : rawRarity;
        const finalRarity = effectiveGame === 'riftbound'
          ? (riftboundDotggService.normalizeRiftboundRarity(cleanedRarity) || cleanedRarity)
          : cleanedRarity;

        const requestedFinish = normalizeCanonicalFinish(entry.finish || candidate.finish, effectiveGame, finalRarity);
        const finalFinish = effectiveGame === 'riftbound' && riftboundDotggService.isRiftboundHigherRarity(finalRarity)
          ? 'Foil'
          : (requestedFinish || (effectiveGame === 'riftbound' ? 'Normale' : inferFinishFromRarity(finalRarity)));

        const defaultEd = effectiveGame === 'yugioh' ? '1st Edition' : 'Standard';
        const finalEdition = String(entry.edition || candidate.edition || defaultEd).trim() || defaultEd;
        const rawArt = String(candidate.artVariant || 'standard').trim().toLowerCase();
        const finalArtVariant = (effectiveGame === 'mtg' || effectiveGame === 'riftbound')
          ? (rawArt || 'standard')
          : (rawArt === 'extended' ? 'extended' : 'standard');

        let rawCodeUpper = String(candidate.code || `${candidate.setCode || 'MISC'}-${candidate.collectorNumber || '001'}`).trim().toUpperCase();
        if (effectiveGame === 'yugioh') {
          const ygoLangCodeMatch = /^([A-Z0-9]{2,6})-(IT|EN|JA|DE|FR|ES)?([A-Z]{0,2})(\d{1,4})$/i.exec(rawCodeUpper);
          if (ygoLangCodeMatch && !ygoLangCodeMatch[2]) {
            const sc = ygoLangCodeMatch[1].toUpperCase();
            const alpha = ygoLangCodeMatch[3] ? ygoLangCodeMatch[3].toUpperCase() : '';
            const digits = ygoLangCodeMatch[4];
            const padded = digits.length < 3 ? digits.padStart(3, '0') : digits;
            rawCodeUpper = `${sc}-${explicitLang}${alpha}${padded}`;
          }
        }
        const expCode = String(candidate.setCode || rawCodeUpper.split('-')[0] || 'MISC').trim().toUpperCase();
        const colNum = String(candidate.collectorNumber || rawCodeUpper.split('-').slice(1).join('-') || '001').trim();
        const imgSmall = effectiveGame === 'riftbound'
          ? resolveRiftboundPrintImageUrl(candidate.imageUrl, rawCodeUpper)
          : String(candidate.imageUrl || '').replace(/^http:\/\//i, 'https://');
        const imgLarge = effectiveGame === 'riftbound'
          ? resolveRiftboundPrintImageUrl(candidate.imageUrlLarge || candidate.imageUrl, rawCodeUpper)
          : String(candidate.imageUrlLarge || candidate.imageUrl || '').replace(/^http:\/\//i, 'https://');

        const priceNum = Number(candidate.price);
        const validPrice = Number.isFinite(priceNum) && priceNum > 0 ? priceNum : 0;

        const up = store.upsertCatalogChain({
          game: effectiveGame,
          gameId: effectiveGame,
          name: String(candidate.name || candidate.englishName).trim(),
          englishName: String(candidate.englishName || candidate.name).trim(),
          expansionCode: expCode,
          expansion: String(candidate.setName || expCode).trim(),
          collectorNumber: colNum,
          code: rawCodeUpper,
          rarity: finalRarity,
          finish: finalFinish,
          edition: finalEdition,
          artVariant: finalArtVariant,
          language: canonicalLang,
          languageIso: langIso,
          passcode: candidate.passcode || null,
          imageUrl: imgSmall,
          imageUrlLarge: imgLarge,
          scryfallId: candidate.scryfallId || candidate.externalIds?.scryfallId || null,
          dotggId: candidate.dotggId || candidate.externalIds?.dotggId || null,
          cmMin: validPrice,
          cmTrend: validPrice,
          ...(validPrice > 0 ? { marketAvgEur: validPrice } : {}),
          ...(candidate.isEstimate !== undefined ? { cmIsEstimate: Boolean(candidate.isEstimate) } : {}),
          ...(candidate.priceSource ? { priceSource: candidate.priceSource } : {})
        });

        const commitRes = store.addOrUpdateInventory({
          variantId: up.variant.variantId,
          language: canonicalLang,
          deltaQty: qty,
          roiSignature: null
        });

        legacyEntries.push({
          enrichedVariant: {
            ...up.variant,
            name: up.concept.localizedNames?.it || up.concept.canonicalName,
            englishName: up.concept.canonicalName,
            expansion: up.slot.setName,
            imageUrl: up.variant.imageUrl || up.concept.imageUrl,
            imageUrlLarge: up.variant.imageUrlLarge || up.concept.imageUrlLarge
          },
          language: canonicalLang,
          deltaQty: qty
        });

        totalCopiesAdded += qty;
        committedItems.push({
          variantId: up.variant.variantId,
          code: rawCodeUpper,
          quantity: qty,
          language: canonicalLang,
          finish: finalFinish,
          ...commitRes
        });
      }

      if (committedItems.length === 0) {
        sendJson(res, 400, { success: false, error: 'Nessun candidato valido da importare.' });
        return true;
      }

      if (clientOpId) {
        store.recordProcessedOpId(clientOpId);
      }

      await store.flushSave();
      const legacySync = await syncVariantsBatchToLegacyStores(ctx, legacyEntries);
      metaDeckRepository.invalidateRankingCache(gameId);

      sendJson(res, 200, {
        ok: true,
        success: true,
        tursoSynced: legacySync.tursoSynced,
        ...(legacySync.tursoError ? { tursoError: legacySync.tursoError } : {}),
        addedCount: committedItems.length,
        totalCopiesAdded,
        items: committedItems
      });
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  // 2c. Ricerca Catalogo Server-Side (/api/catalog/search, focus Riftbound con cache 30 min)
  if (urlPath === '/api/catalog/search' && req.method === 'GET') {
    try {
      const gameId = normalizeCanonicalGameId(
        parsedUrl.searchParams.get('game') || parsedUrl.searchParams.get('gameId') || 'riftbound'
      );
      const q = String(parsedUrl.searchParams.get('q') || '').trim();
      const limit = Math.min(50, Math.max(1, parseInt(parsedUrl.searchParams.get('limit') || '25', 10) || 25));

      if (!q || q.length < 2) {
        sendJson(res, 200, {
          success: true,
          gameId,
          query: q,
          source: 'local',
          results: [],
          total: 0
        });
        return true;
      }

      const cacheKey = `${gameId}::${q.toLowerCase()}::${limit}`;
      const cached = catalogSearchCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        sendJson(res, 200, {
          ...cached.payload,
          cached: true
        });
        return true;
      }

function sortRiftboundPrints(prints) {
  const parseCode = (code) => {
    const upper = String(code || '').trim().toUpperCase();
    const m = /^([A-Z0-9]+)-(\d+)([A-Z]*)$/.exec(upper);
    if (!m) return { set: upper, num: Number.MAX_SAFE_INTEGER, suffix: '', raw: upper };
    return { set: m[1], num: parseInt(m[2], 10), suffix: m[3] || '', raw: upper };
  };
  return [...prints].sort((a, b) => {
    const pa = parseCode(a.printedCode || a.code || a.dotggId);
    const pb = parseCode(b.printedCode || b.code || b.dotggId);
    if (pa.set !== pb.set) return pa.set.localeCompare(pb.set);
    if (pa.num !== pb.num) return pa.num - pb.num;
    if ((pa.suffix === '') !== (pb.suffix === '')) return pa.suffix === '' ? -1 : 1;
    if (pa.suffix !== pb.suffix) return pa.suffix.localeCompare(pb.suffix);
    return pa.raw.localeCompare(pb.raw);
  });
}



      // 1. Ricerca locale immediata nel 4-level store (0ms) - per Riftbound la fonte primaria è DotGG
      const localResults = gameId === 'riftbound' ? [] : searchLocalCatalogStore(store, gameId, q, limit);
      const mergedByKey = new Map();
      for (const card of localResults) {
        mergedByKey.set(String(card.englishName || card.name).toLowerCase(), card);
      }

      let sourceUsed = localResults.length > 0 ? 'local_store' : 'empty';
      let warning = null;

      // 1b. Per Yu-Gi-Oh!, se la query è un codice set (es. L26D-ITX11), normalizza -IT/-DE/-FR/-ES/-PT -> -EN
      // prima di interrogare YGOPRODeck.
      if (gameId === 'yugioh' && mergedByKey.size < limit) {
        const ygoCode = normalizeYgoSetCodeToEn(q);
        if (ygoCode) {
          try {
            const setInfo = await httpsGetJson(
              `https://db.ygoprodeck.com/api/v7/cardsetsinfo.php?setcode=${encodeURIComponent(ygoCode.normalizedEnCode)}`
            );
            if (setInfo && setInfo.id) {
              const cardInfo = await httpsGetJson(
                `https://db.ygoprodeck.com/api/v7/cardinfo.php?id=${encodeURIComponent(String(setInfo.id))}`
              );
              const ygoCard = cardInfo?.data?.[0];
              if (ygoCard) {
                const imgSmall = ygoCard.card_images?.[0]?.image_url_small || '';
                const imgLarge = ygoCard.card_images?.[0]?.image_url || imgSmall;
                const prints = (Array.isArray(ygoCard.card_sets) ? ygoCard.card_sets : []).map((cs) => {
                  const rawCode = String(cs.set_code || '').toUpperCase();
                  const isMatched = rawCode === ygoCode.normalizedEnCode;
                  const parts = rawCode.split('-');
                  const sCode = parts[0] || ygoCode.setCode;
                  const col = (parts[1] || '').replace(/^(EN|IT|DE|FR|ES|SP|PT)/i, '') || ygoCode.collectorNumber;
                  return {
                    printKey: `ygo_${ygoCard.id}_${rawCode}`,
                    gameId: 'yugioh',
                    cardName: ygoCard.name,
                    englishName: ygoCard.name,
                    setCode: sCode,
                    setName: cs.set_name || sCode,
                    collectorNumber: col,
                    printedCode: isMatched ? ygoCode.originalCode : rawCode,
                    printedTotal: null,
                    rarity: cs.set_rarity || setInfo.set_rarity || 'Common',
                    availableFinishes: ['Normale', 'Foil'],
                    defaultFinish: /common/i.test(cs.set_rarity || '') ? 'Normale' : 'Foil',
                    availableEditions: ['1st Edition', 'Unlimited', 'Limited Edition'],
                    defaultEdition: '1st Edition',
                    imageUrl: imgSmall,
                    imageUrlLarge: imgLarge,
                    priceEur: Number(cs.set_price) ? Number((Number(cs.set_price) * 0.92).toFixed(2)) : null,
                    priceFoilEur: null,
                    matchedQueryCode: isMatched,
                    externalIds: {}
                  };
                });
                const key = String(ygoCard.name || '').toLowerCase();
                if (!mergedByKey.has(key)) {
                  mergedByKey.set(key, {
                    id: String(ygoCard.id),
                    gameId: 'yugioh',
                    name: ygoCard.name,
                    englishName: ygoCard.name,
                    subtitle: [ygoCard.type, ygoCard.attribute].filter(Boolean).join(' • ') || 'YUGIOH',
                    imageUrl: imgSmall,
                    imageUrlLarge: imgLarge,
                    passcode: String(ygoCard.id),
                    cardType: ygoCard.type || '',
                    attribute: ygoCard.attribute || '',
                    hp: null,
                    oracleText: ygoCard.desc || '',
                    prints,
                    printsFetchRef: null,
                    source: 'ygoprodeck_setcode'
                  });
                  sourceUsed = localResults.length > 0 ? 'local+ygoprodeck' : 'ygoprodeck';
                }
              }
            }
          } catch (_) {
            // Set non ancora indicizzato su YGOPRODeck: prosegue senza errore bloccante
          }
        }
      }

      // 1c. Per Magic: The Gathering (mtg), interroga Scryfall con immagini https:// garantite
      if (gameId === 'mtg' && mergedByKey.size < limit) {
        try {
          let scryfallCards = [];
          const codeMatch = /^([A-Za-z0-9]{2,5})[\s-]+(\d+[A-Za-z★]*)$/.exec(q);
          if (codeMatch) {
            const setLower = codeMatch[1].toLowerCase();
            const normCol = normalizeMtgCollectorNumber(codeMatch[2]);
            let exactScry = await fetchScryfallJson(
              `https://api.scryfall.com/cards/${encodeURIComponent(setLower)}/${encodeURIComponent(normCol.normalized)}`
            );
            if ((!exactScry || exactScry.object !== 'card') && normCol.raw && normCol.raw !== normCol.normalized) {
              exactScry = await fetchScryfallJson(
                `https://api.scryfall.com/cards/${encodeURIComponent(setLower)}/${encodeURIComponent(normCol.raw)}`
              );
            }
            if (exactScry && exactScry.object === 'card') {
              scryfallCards = [exactScry];
            }
          }

          if (scryfallCards.length === 0) {
            const searchRes = await fetchScryfallJson(
              `https://api.scryfall.com/cards/search?q=${encodeURIComponent(q)}&unique=prints`
            );
            if (Array.isArray(searchRes?.data) && searchRes.data.length > 0) {
              scryfallCards = searchRes.data;
            }
          }

          if (scryfallCards.length === 0) {
            const fuzzyCard = await fetchScryfallJson(
              `https://api.scryfall.com/cards/named?fuzzy=${encodeURIComponent(q)}`
            );
            if (fuzzyCard && fuzzyCard.object === 'card') {
              scryfallCards = [fuzzyCard];
            }
          }

          if (scryfallCards.length > 0) {
            sourceUsed = localResults.length > 0 ? 'local+scryfall' : 'scryfall';
            for (const sc of scryfallCards) {
              const imgs = extractScryfallImages(sc);
              const finishes = Array.isArray(sc.finishes) && sc.finishes.length > 0 ? sc.finishes : ['nonfoil', 'foil'];
              const treatment = deriveMtgTreatment(sc);
              const sCode = String(sc.set || '').toUpperCase();
              const colNum = String(sc.collector_number || '');
              const rarityCap = String(sc.rarity || 'rare');
              const rarityLabel = rarityCap.charAt(0).toUpperCase() + rarityCap.slice(1);
              const defaultFin = finishes.includes('nonfoil')
                ? 'Non-Foil'
                : formatMtgFinishLabel(finishes[0]);
              const availableFinishes = finishes.map((f) => formatMtgFinishLabel(f));

              const printObj = {
                printKey: `mtg_${sc.id}`,
                gameId: 'mtg',
                scryfallId: sc.id,
                cardName: sc.printed_name || sc.name,
                englishName: sc.name,
                setCode: sCode,
                setName: sc.set_name || sCode,
                collectorNumber: colNum,
                printedCode: `${sCode} ${colNum}`.trim(),
                printedTotal: sc.card_count || null,
                rarity: rarityLabel,
                finishes,
                availableFinishes,
                defaultFinish: defaultFin,
                availableEditions: ['Standard'],
                defaultEdition: 'Standard',
                treatmentLabel: treatment.treatmentLabel,
                artVariant: treatment.artVariant,
                imageUrl: imgs.imageUrl,
                imageUrlLarge: imgs.imageUrlLarge,
                priceEur: sc.prices?.eur ? Number(sc.prices.eur) : null,
                priceFoilEur: sc.prices?.eur_foil ? Number(sc.prices.eur_foil) : null,
                externalIds: { scryfallId: sc.id }
              };

              const key = String(sc.oracle_id || sc.name || '').toLowerCase();
              if (!mergedByKey.has(key)) {
                if (mergedByKey.size >= limit) continue;
                mergedByKey.set(key, {
                  id: sc.oracle_id || sc.id,
                  gameId: 'mtg',
                  name: sc.printed_name || sc.name,
                  englishName: sc.name,
                  subtitle: [sc.type_line, sCode].filter(Boolean).join(' • ') || 'MTG',
                  imageUrl: imgs.imageUrl,
                  imageUrlLarge: imgs.imageUrlLarge,
                  scryfallId: sc.id,
                  setCode: sCode,
                  collectorNumber: colNum,
                  rarity: rarityLabel,
                  finishes,
                  treatmentLabel: treatment.treatmentLabel,
                  passcode: null,
                  cardType: sc.type_line || '',
                  attribute: Array.isArray(sc.colors) ? sc.colors.join('/') : '',
                  hp: null,
                  oracleText: sc.oracle_text || sc.card_faces?.[0]?.oracle_text || '',
                  prints: [printObj],
                  printsFetchRef: null,
                  source: 'scryfall'
                });
              } else {
                const existing = mergedByKey.get(key);
                if (!existing.imageUrl && imgs.imageUrl) existing.imageUrl = imgs.imageUrl;
                if (!existing.imageUrlLarge && imgs.imageUrlLarge) existing.imageUrlLarge = imgs.imageUrlLarge;
                const seenPrintKeys = new Set((existing.prints || []).map((p) => p.printKey));
                if (!seenPrintKeys.has(printObj.printKey)) {
                  existing.prints.push(printObj);
                }
              }
            }
          }
        } catch (err) {
          warning = warning || `Scryfall non disponibile (${err.message})`;
        }
      }

      // 2. Fonte primaria per Riftbound: catalogo DotGG deduplicato per codice fisico uppercase
      if (gameId === 'riftbound') {
        try {
          const catalog = await riftboundDotggService.getCatalog();
          const qLower = q.toLowerCase();
          const qNorm = riftboundDotggService.normalizeRiftboundName(q);
          const dotggHits = [];
          for (const c of catalog.cards || []) {
            if (
              c.id.toLowerCase().includes(qLower) ||
              c.name.toLowerCase().includes(qLower) ||
              (qNorm && c.normalizedName && c.normalizedName.includes(qNorm))
            ) {
              dotggHits.push(c);
            }
          }
          if (dotggHits.length > 0) {
            sourceUsed = 'dotgg';
            const seenCodesGlobal = new Set();
            for (const c of dotggHits) {
              const printCodeUpper = String(c.id || '').trim().toUpperCase();
              if (!printCodeUpper || seenCodesGlobal.has(printCodeUpper)) continue;
              seenCodesGlobal.add(printCodeUpper);

              const idParts = printCodeUpper.split('-');
              const sCode = String(idParts[0] || '').toUpperCase();
              const colNum = String(idParts.slice(1).join('-') || '').toUpperCase();
              const finishes = riftboundDotggService.deriveRiftboundFinishes(c);
              const treatment = riftboundDotggService.deriveRiftboundTreatment(c, colNum);
              const normP = riftboundDotggService.extractRiftboundPriceByFinish(c, 'Normale');
              const foilP = riftboundDotggService.extractRiftboundPriceByFinish(c, 'Foil');
              const imgHttps = resolveRiftboundPrintImageUrl(c.imageUrl, printCodeUpper);
              const printObj = {
                printKey: `dotgg__${printCodeUpper}`,
                gameId: 'riftbound',
                dotggId: c.id,
                cardName: c.name,
                englishName: c.name,
                setCode: sCode,
                setName: c.setName || sCode,
                collectorNumber: colNum,
                printedCode: printCodeUpper,
                printedTotal: null,
                rarity: c.rarity || 'Common',
                finishes,
                availableFinishes: finishes,
                defaultFinish: finishes[0] || 'Normale',
                availableEditions: ['Standard'],
                defaultEdition: 'Standard',
                artVariant: treatment.artVariant,
                treatmentLabel: treatment.treatmentLabel,
                imageUrl: imgHttps,
                imageUrlLarge: imgHttps,
                cmPrice: Number(c.cmPrice || 0),
                cmFoilPrice: Number(c.cmFoilPrice || 0),
                priceEur: normP.eurPrice > 0 ? normP.eurPrice : null,
                priceFoilEur: foilP.eurPrice > 0 ? foilP.eurPrice : null,
                isEstimate: Boolean(normP.isEstimate || foilP.isEstimate),
                externalIds: { dotggId: c.id }
              };
              const groupKey = String(c.name || '').toLowerCase();
              if (!mergedByKey.has(groupKey)) {
                if (mergedByKey.size >= limit) continue;
                mergedByKey.set(groupKey, {
                  id: `dotgg__${printCodeUpper}`,
                  dotggId: c.id,
                  gameId: 'riftbound',
                  name: c.name,
                  englishName: c.name,
                  subtitle: [Array.isArray(c.type) ? c.type.join(' ') : c.type, c.rarity].filter(Boolean).join(' • ') || 'Riftbound',
                  imageUrl: imgHttps,
                  imageUrlLarge: imgHttps,
                  setCode: sCode,
                  collectorNumber: colNum,
                  rarity: c.rarity || 'Common',
                  finishes,
                  cmPrice: Number(c.cmPrice || 0),
                  cmFoilPrice: Number(c.cmFoilPrice || 0),
                  passcode: null,
                  cardType: Array.isArray(c.type) ? c.type.join(' ') : '',
                  attribute: Array.isArray(c.domains) ? c.domains.join(', ') : '',
                  hp: null,
                  oracleText: c.effect || '',
                  prints: [printObj],
                  printsFetchRef: null,
                  source: 'dotgg_catalog'
                });
              } else {
                const existing = mergedByKey.get(groupKey);
                existing.prints.push(printObj);
              }
            }
            for (const entry of mergedByKey.values()) {
              entry.prints = sortRiftboundPrints(entry.prints || []);
              if (entry.prints[0]?.imageUrl) {
                entry.imageUrl = entry.prints[0].imageUrl;
                entry.imageUrlLarge = entry.prints[0].imageUrlLarge || entry.prints[0].imageUrl;
              }
            }
          }
        } catch (err) {
          warning = `DotGG Riftbound non disponibile (${err.message})`;
        }

        // Fallback locale deduplicato solo se DotGG non ha prodotto risultati
        if (mergedByKey.size === 0) {
          const fallbackLocal = searchLocalCatalogStore(store, gameId, q, limit);
          if (fallbackLocal.length > 0) {
            sourceUsed = 'local_store';
            for (const card of fallbackLocal) {
              const dedupMap = new Map();
              for (const p of card.prints || []) {
                const codeUpper = String(p.printedCode || `${p.setCode || ''}-${p.collectorNumber || ''}`).trim().toUpperCase();
                if (!codeUpper || dedupMap.has(codeUpper)) continue;
                const img = resolveRiftboundPrintImageUrl(null, codeUpper);
                dedupMap.set(codeUpper, {
                  ...p,
                  printedCode: codeUpper,
                  imageUrl: img,
                  imageUrlLarge: img
                });
              }
              const sortedPrints = sortRiftboundPrints(Array.from(dedupMap.values()));
              mergedByKey.set(String(card.englishName || card.name).toLowerCase(), {
                ...card,
                prints: sortedPrints
              });
            }
          }
        }
      }

      if (gameId === 'riftbound' && mergedByKey.size === 0) {
        let fetchedExternal = false;
        try {
          const jt = await searchJustTcgCatalog(ctx, gameId, q, limit);
          if (jt.items.length > 0) {
            fetchedExternal = true;
            sourceUsed = localResults.length > 0 ? 'local+justtcg' : 'justtcg';
            for (const item of jt.items) {
              const key = String(item.englishName || item.name).toLowerCase();
              if (!mergedByKey.has(key)) {
                mergedByKey.set(key, item);
              } else {
                const existing = mergedByKey.get(key);
                const existingCodes = new Set((existing.prints || []).map((p) => p.printedCode));
                for (const p of item.prints || []) {
                  if (!existingCodes.has(p.printedCode)) {
                    existing.prints.push(p);
                  }
                }
              }
            }
          } else if (jt.skipped === 'QUOTA_EXCEEDED') {
            warning = 'Quota mensile JustTCG esaurita.';
          }
        } catch (err) {
          warning = `JustTCG non disponibile (${err.status || err.code || err.message})`;
        }

        if (!fetchedExternal && mergedByKey.size < limit) {
          try {
            const ct = await searchCardTraderCatalog(ctx, gameId, q, limit);
            if (ct.items.length > 0) {
              sourceUsed = localResults.length > 0 ? 'local+cardtrader' : 'cardtrader';
              for (const item of ct.items) {
                const key = String(item.englishName || item.name).toLowerCase();
                if (!mergedByKey.has(key)) {
                  mergedByKey.set(key, item);
                }
              }
            }
          } catch (err) {
            warning = warning || `CardTrader non disponibile (${err.status || err.message})`;
          }
        }
      }

      const finalResults = Array.from(mergedByKey.values()).slice(0, limit);
      const responsePayload = {
        success: true,
        gameId,
        query: q,
        source: sourceUsed,
        results: finalResults,
        total: finalResults.length,
        ...(warning ? { warning } : {})
      };

      catalogSearchCache.set(cacheKey, {
        expiresAt: Date.now() + CATALOG_SEARCH_CACHE_TTL_MS,
        payload: responsePayload
      });

      sendJson(res, 200, responsePayload);
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  // 2d. Ricerca Manuale Riftbound (DotGG catalog con miniature WebP, finishes e prezzi EUR)
  if (urlPath === '/api/riftbound/cards/search' && req.method === 'GET') {
    try {
      const q = String(parsedUrl.searchParams.get('q') || '').trim();
      const setFilter = String(parsedUrl.searchParams.get('set') || parsedUrl.searchParams.get('setCode') || '').trim().toUpperCase();
      const limit = Math.min(100, Math.max(1, parseInt(parsedUrl.searchParams.get('limit') || '40', 10) || 40));

      const catalog = await riftboundDotggService.getCatalog();
      const qLower = q.toLowerCase();
      const qNorm = riftboundDotggService.normalizeRiftboundName(q);
      const results = [];

      const seenDotggCodes = new Set();
      for (const c of catalog.cards || []) {
        const printCodeUpper = String(c.id || '').trim().toUpperCase();
        if (!printCodeUpper || seenDotggCodes.has(printCodeUpper)) continue;
        const idParts = printCodeUpper.split('-');
        const sCode = String(idParts[0] || '').toUpperCase();
        if (setFilter && sCode !== setFilter) continue;
        if (q) {
          const matchesId = c.id.toLowerCase().includes(qLower);
          const matchesName = c.name.toLowerCase().includes(qLower) || (qNorm && c.normalizedName && c.normalizedName.includes(qNorm));
          const matchesSet = (c.setName || '').toLowerCase().includes(qLower);
          if (!matchesId && !matchesName && !matchesSet) continue;
        }
        seenDotggCodes.add(printCodeUpper);
        const colNum = String(idParts.slice(1).join('-') || '').toUpperCase();
        const finishes = riftboundDotggService.deriveRiftboundFinishes(c);
        const treatment = riftboundDotggService.deriveRiftboundTreatment(c, colNum);
        const normP = riftboundDotggService.extractRiftboundPriceByFinish(c, 'Normale');
        const foilP = riftboundDotggService.extractRiftboundPriceByFinish(c, 'Foil');
        const imgHttps = resolveRiftboundPrintImageUrl(c.imageUrl, printCodeUpper);
        results.push({
          dotggId: c.id,
          id: printCodeUpper,
          code: printCodeUpper,
          name: c.name,
          englishName: c.name,
          setCode: sCode,
          setName: c.setName || sCode,
          collectorNumber: colNum,
          rarity: c.rarity || 'Common',
          finishes,
          artVariant: treatment.artVariant,
          treatmentLabel: treatment.treatmentLabel,
          cmPrice: Number(c.cmPrice || 0),
          cmFoilPrice: Number(c.cmFoilPrice || 0),
          eurPrice: normP.eurPrice > 0 ? normP.eurPrice : null,
          eurFoilPrice: foilP.eurPrice > 0 ? foilP.eurPrice : null,
          isEstimate: Boolean(normP.isEstimate || foilP.isEstimate),
          imageUrl: imgHttps,
          imageUrlLarge: imgHttps,
          domains: c.domains || [],
          type: c.type || [],
          supertype: c.supertype || '',
          banned: Boolean(c.banned)
        });
        if (results.length >= limit) break;
      }

      const sortedResults = sortRiftboundPrints(results);
      sendJson(res, 200, {
        success: true,
        gameId: 'riftbound',
        query: q,
        results: sortedResults,
        total: sortedResults.length
      });
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  // 3. Tracker Espansioni (UserExpansionProgress incrementale)
  if (urlPath === '/api/arch/expansions' && req.method === 'GET') {
    const gameId = parsedUrl.searchParams.get('gameId') || 'yugioh';
    const sets = Object.values(store.data.sets)
      .filter((s) => s.gameId === gameId)
      .map((s) => store.recomputeSetProgress(s.setId))
      .filter(Boolean)
      .sort((a, b) => b.fullSet.owned - a.fullSet.owned);

    sendJson(res, 200, { success: true, gameId, expansions: sets });
    return true;
  }

  // 4. Binder View (3x3) + Idratazione Completa Slot Espansione + Want List Esportabile
  if (urlPath === '/api/arch/binder' && req.method === 'GET') {
    const setId = parsedUrl.searchParams.get('setId');
    const shouldHydrate = parsedUrl.searchParams.get('hydrate') !== '0';
    if (!setId) {
      sendJson(res, 400, { success: false, error: 'Parametro setId mancante' });
      return true;
    }
    if (shouldHydrate) {
      await store.hydrateYugiohExpansionSlots(setId);
    }
    const binder = store.getBinderView(setId);
    if (!binder) {
      sendJson(res, 404, { success: false, error: 'Espansione non trovata' });
      return true;
    }
    sendJson(res, 200, { success: true, ...binder });
    return true;
  }

  // 5. Ricerca Avanzata per Criteri (Sez. 4)
  if (urlPath === '/api/arch/search' && req.method === 'GET') {
    const gameId = parsedUrl.searchParams.get('gameId') || 'yugioh';
    const query = parsedUrl.searchParams.get('query') || '';
    const attribute = parsedUrl.searchParams.get('attribute') || '';
    const cardCategory = parsedUrl.searchParams.get('cardCategory') || '';
    const ownedOnly = parsedUrl.searchParams.get('ownedOnly') === '1';

    const results = store.searchConceptsAdvanced({
      gameId,
      query,
      attribute,
      cardCategory,
      ownedOnly
    });
    sendJson(res, 200, { success: true, count: results.length, results });
    return true;
  }

  // 6. Motore Statistico Sinergie PMI / Lift + Fallback Deterministico (Sez. 4)
  if (urlPath === '/api/arch/synergies' && req.method === 'GET') {
    const gameId = parsedUrl.searchParams.get('gameId') || 'yugioh';
    const cardName = (parsedUrl.searchParams.get('cardName') || '').trim();
    const archetype = (parsedUrl.searchParams.get('archetype') || '').trim();
    const cardType = (parsedUrl.searchParams.get('cardType') || '').trim();
    const race = (parsedUrl.searchParams.get('race') || '').trim();
    const attribute = (parsedUrl.searchParams.get('attribute') || '').trim();
    const format = parsedUrl.searchParams.get('format') || '';
    const queryTarget = cardName || archetype || cardType || race;
    if (!queryTarget) {
      sendJson(res, 400, { success: false, error: 'Specifica cardName, archetype, cardType o race' });
      return true;
    }
    const dataset = metaDeckRepository.getDecks(gameId, { format });
    const report = await computeSynergiesWithFallback(queryTarget, gameId, dataset.decks, {
      store,
      archetype,
      cardType,
      race,
      attribute
    });
    sendJson(res, 200, {
      success: true,
      ...report,
      decksAnalyzed: dataset.decksAnalyzed,
      updatedAt: dataset.updatedAt
    });
    return true;
  }

  // 7. Killer Feature: Motore Dinamico Ranking & Sintesi On-Demand (Collezione -> Mazzi Curati + Dinamici)
  if (urlPath === '/api/arch/gap-analysis' && req.method === 'GET') {
    const gameId = parsedUrl.searchParams.get('gameId') || 'yugioh';
    const rawMinPct = parsedUrl.searchParams.get('minPct');
    const minPct = rawMinPct !== null && rawMinPct !== '' && Number.isFinite(Number(rawMinPct))
      ? Number(rawMinPct)
      : 0;
    const format = parsedUrl.searchParams.get('format') || '';
    const tier = parsedUrl.searchParams.get('tier') || 'all';
    const includeRogue = parsedUrl.searchParams.get('includeRogue') !== '0';
    const includeSide = parsedUrl.searchParams.get('includeSide') === '1';
    const query = (parsedUrl.searchParams.get('q') || '').trim();

    const cacheKey = `${gameId}|${minPct}|${format}|${tier}|${includeRogue ? 1 : 0}|${includeSide ? 1 : 0}|${query.toLowerCase()}`;
    const cachedRanking = metaDeckRepository.getCachedRanking(cacheKey);
    if (cachedRanking) {
      sendJson(res, 200, cachedRanking);
      return true;
    }

    const dataset = metaDeckRepository.getDecks(gameId, { format, tier, includeRogue });
    const conceptMaps = store.getConceptMapsForGapAnalysis(gameId);
    const analysis = await runDynamicDeckGapAnalysis(
      conceptMaps,
      conceptMaps.lowestPriceByConceptId,
      dataset.decks,
      {
        gameId,
        minOwnershipPct: minPct,
        includeSide,
        format,
        query,
        store
      }
    );

    const payload = {
      success: true,
      gameId,
      decksAnalyzed: Math.max(dataset.decksAnalyzed, analysis.decks.length),
      updatedAt: dataset.updatedAt,
      ...(query ? { query, resolvedArchetype: analysis.resolvedArchetype } : {}),
      discoveredArchetypes: analysis.discoveredArchetypes,
      stapleCoverage: analysis.stapleCoverage,
      decks: analysis.decks
    };

    metaDeckRepository.setCachedRanking(cacheKey, gameId, payload);
    sendJson(res, 200, payload);
    return true;
  }

  // =========================================================
  // B. ENDPOINTS SCANNER A 3 BANDE (/api/scanner/*)
  // =========================================================

  if (urlPath === '/api/scanner/status' && req.method === 'GET') {
    const savedKey = getSavedGeminiKey();
    sendJson(res, 200, {
      success: true,
      ready: true,
      architectureVersion: '2.0-multi-tcg-no-grading',
      model: GEMINI_MODEL,
      geminiConfigured: !!savedKey,
      geminiKeyMasked: savedKey ? `${savedKey.slice(0, 6)}...${savedKey.slice(-4)}` : null,
      cardTraderConfigured: !!ctx.getCardTraderToken(),
      justTcgConfigured: !!ctx.getJustTcgKey(),
      twoFactorEnabled: !!(ctx.authConfig && ctx.authConfig.enabled),
      lanIps: getLanIpAddresses(),
      port: ctx.PORT
    });
    return true;
  }

  if (urlPath === '/api/scanner/set-gemini-key' && req.method === 'POST') {
    if (!checkWriteAuth()) {
      sendJson(res, 401, { success: false, error: 'Effettua prima il login 2FA per salvare la chiave sul server.' });
      return true;
    }
    try {
      const payload = await readJsonBody(req);
      const apiKey = String(payload.geminiApiKey || '').trim();
      runtimeGeminiApiKey = apiKey;
      await dbClient.setKv('gemini_api_key', apiKey);
      sendJson(res, 200, { success: true, geminiConfigured: !!getSavedGeminiKey() });
      return true;
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 400, { success: false, error: err.message });
      }
    }
    return true;
  }

  // Analisi Fotocamera: Identificazione + ROI + Classificazione Banda A / B / C
  if (urlPath === '/api/scanner/analyze' && req.method === 'POST') {
    const t0 = Date.now();
    let tStep = t0;
    const logTrace = (label, extra = '') => {
      const now = Date.now();
      const delta = now - tStep;
      tStep = now;
      console.log(`[SCAN_TRACE] +${delta}ms ${label}${extra ? ` ${extra}` : ''}`);
      return delta;
    };

    try {
      const payload = await readJsonBody(req);
      const imageBase64 = payload.imageBase64 || payload.frontBase64;
      const activeGameId = payload.gameId || 'yugioh';

      if (!imageBase64) {
        logTrace('payload_empty');
        sendJson(res, 400, {
          success: false,
          ok: false,
          errorCode: 'EMPTY_IMAGE',
          code: 'EMPTY_IMAGE',
          message: 'Immagine carta mancante o vuota.',
          error: 'Immagine carta mancante o vuota.',
          detail: 'Campo imageBase64/frontBase64 assente o vuoto nel body JSON.',
          errorDetail: 'Campo imageBase64/frontBase64 assente o vuoto nel body JSON.',
          details: 'Campo imageBase64/frontBase64 assente o vuoto nel body JSON.'
        });
        return true;
      }

      logTrace('payload_ok', `(game=${activeGameId}, b64Len=${String(imageBase64).length})`);

      const activeKey = String(payload.geminiApiKey || '').trim() || getSavedGeminiKey();
      if (payload.geminiApiKey && !getSavedGeminiKey()) {
        runtimeGeminiApiKey = String(payload.geminiApiKey).trim();
        Promise.resolve(dbClient.setKv('gemini_api_key', runtimeGeminiApiKey)).catch(() => {});
      }

      const { extracted, roiSignature } = await extractCardIdentityAndRoi({
        imageBase64,
        activeGameId,
        geminiApiKey: activeKey
      });
      const visionMs = logTrace(
        'gemini_ok',
        `(model=${extracted?.modelUsed || 'default'}, name="${extracted?.printedName || ''}", set="${extracted?.setCode || ''}")`
      );

      const resolution = await resolveCandidatesAndConfidenceBand({
        extracted,
        roiSignature,
        activeGameId,
        catalogStore: store,
        helpers: {
          fetchYgoProDeck: ctx.fetchYgoProDeck,
          fetchCardTraderPrice: ctx.fetchCardTraderPrice,
          getAllExpansions: ctx.getAllExpansions,
          getExpansionBlueprints: ctx.getExpansionBlueprints,
          listCardTraderPrintVariants: ctx.listCardTraderPrintVariants,
          canonicalizeYgoRarity: ctx.canonicalizeYgoRarity
        }
      });
      const dbMs = logTrace(
        'catalog_ok',
        `(band=${resolution?.confidenceBand || 'C'}, candidates=${resolution?.candidates?.length || 0})`
      );

      // Sezione 1.4 & Sezione 7: mostra il Resoconto di Conferma 1-tap di default
      // (auto-commit silenzioso solo se esplicitamente richiesto dal client)
      let autoCommitted = null;
      let autoCommitTursoSynced = undefined;
      if (resolution.confidenceBand === 'A' && payload.allowAutoCommit === true && checkWriteAuth()) {
        const chosen = resolution.candidates[0];
        autoCommitted = store.addOrUpdateInventory({
          variantId: chosen.variantId,
          language: resolution.language,
          deltaQty: 1,
          roiSignature
        });
        await store.flushSave();
        const legacySync = await syncVariantToLegacyStores(ctx, chosen, resolution.language, 1);
        autoCommitTursoSynced = legacySync.tursoSynced;
        autoCommitted = {
          ...autoCommitted,
          tursoSynced: legacySync.tursoSynced,
          ...(legacySync.tursoError ? { tursoError: legacySync.tursoError } : {})
        };
        logTrace('autocommit_ok');
      }

      const totalMs = Date.now() - t0;
      sendJson(res, 200, {
        success: true,
        elapsedMs: totalMs,
        timings: { visionMs, dbMs, totalMs },
        extracted,
        ...resolution,
        ...(autoCommitTursoSynced !== undefined ? { tursoSynced: autoCommitTursoSynced } : {}),
        autoCommitted
      });
      return true;
    } catch (err) {
      const errorCode = err?.errorCode || (String(err?.message || '').startsWith('GEMINI_KEY_MISSING') ? 'MISSING_API_KEY' : 'SCAN_ERROR');
      const status =
        Number(err?.httpStatus) ||
        (errorCode === 'MISSING_API_KEY' || errorCode === 'EMPTY_IMAGE' ? 400 : errorCode === 'GEMINI_RATE_LIMIT' ? 503 : 500);
      const message = err?.message || 'Errore sconosciuto durante la scansione';
      const detail = err?.detail || (err?.cause?.message && err.cause.message !== message ? `${message} (${err.cause.message})` : message);
      console.error(`[SCAN_TRACE] +${Date.now() - tStep}ms scan_error (code=${errorCode}, status=${status}, total=${Date.now() - t0}ms): ${detail}`);
      sendJson(res, status, {
        success: false,
        ok: false,
        errorCode,
        code: errorCode,
        message,
        error: message,
        detail,
        errorDetail: detail,
        details: detail
      });
      return true;
    } finally {
      if (res && !res.writableEnded) {
        sendJson(res, 500, {
          success: false,
          ok: false,
          errorCode: 'SCAN_UNTERMINATED_RESPONSE',
          code: 'SCAN_UNTERMINATED_RESPONSE',
          message: 'Risposta di emergenza scanner.',
          error: 'Risposta di emergenza scanner.'
        });
      }
    }
  }

  // Lookup manuale adattivo (supporta Codice Set, Passcode 8 cifre, Frazione X/Y, HP e Nome!)
  if (urlPath === '/api/scanner/lookup-code' && req.method === 'POST') {
    const t0 = Date.now();
    try {
      const payload = await readJsonBody(req);
      const activeGameId = payload.gameId || 'yugioh';
      const rawCodeStr = String(payload.setCode || payload.code || '').trim();

      const syntheticRawScan = {
        fixedAnchors: {
          printedName: payload.name || '',
          canonicalEnglishName: payload.englishName || payload.name || '',
          nameConfidence: 0.96,
          attributeOrFrame: '',
          passcode8Digit: payload.passcode || (/^\d{8}$/.test(rawCodeStr) ? rawCodeStr : ''),
          hpNumber: Number(payload.hp) || 0
        },
        multiRoiReadings: {
          ygoSetStandard: rawCodeStr,
          ygoSetPendulum: '',
          ygoEditionPre2014: payload.edition || '1st Edition',
          ygoEditionPost2014: '',
          footerModernLeft: rawCodeStr,
          footerSecondary: '',
          footerConfidence: 0.95
        },
        languageIsoGuess: payload.languageIso || 'it',
        observedFinishGuess: payload.rarity || payload.finish || ''
      };

      const extracted = parseMultiRoiByGame(activeGameId, syntheticRawScan);
      if (payload.edition) extracted.edition = payload.edition;

      const resolution = await resolveCandidatesAndConfidenceBand({
        extracted,
        roiSignature: null,
        activeGameId,
        catalogStore: store,
        helpers: {
          fetchYgoProDeck: ctx.fetchYgoProDeck,
          fetchCardTraderPrice: ctx.fetchCardTraderPrice,
          getAllExpansions: ctx.getAllExpansions,
          getExpansionBlueprints: ctx.getExpansionBlueprints,
          listCardTraderPrintVariants: ctx.listCardTraderPrintVariants,
          canonicalizeYgoRarity: ctx.canonicalizeYgoRarity
        }
      });

      sendJson(res, 200, {
        success: true,
        elapsedMs: Date.now() - t0,
        extracted,
        ...resolution
      });
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  async function resolveRiftboundDotggPricingForConfirm({
    store,
    variantObj = null,
    name = '',
    code = '',
    setCode = '',
    dotggId = null,
    finish = 'Normale',
    payloadPrice = null
  }) {
    const numPayloadPrice = Number(payloadPrice);
    const existingAvg = Number(variantObj?.priceCache?.marketAvgEur || 0);
    const needsLookup =
      !(numPayloadPrice > 0) && !(existingAvg > 0) ||
      !dotggId ||
      normalizeCanonicalFinish(finish, 'riftbound') !== normalizeCanonicalFinish(variantObj?.finish, 'riftbound');
    if (!needsLookup) {
      return {
        dotggId: dotggId || variantObj?.externalIds?.dotggId || null,
        unitPrice: numPayloadPrice > 0 ? numPayloadPrice : existingAvg,
        isEstimate: Boolean(variantObj?.priceCache?.cmIsEstimate),
        priceSource: variantObj?.priceCache?.priceSource || null
      };
    }

    const concept = variantObj?.conceptId ? store.data.concepts[variantObj.conceptId] : null;
    const printedCode = code || setCode || variantObj?.printedCode || '';
    try {
      const catalog = await riftboundDotggService.getCatalog();
      const dotggCard = riftboundDotggService.findCardByInventoryItem(
        {
          name: concept?.localizedNames?.it || name || '',
          englishName: concept?.canonicalName || name || '',
          canonicalName: concept?.canonicalName || name || '',
          code: printedCode,
          printedCode,
          externalIds: {
            ...(variantObj?.externalIds || {}),
            ...(dotggId ? { dotggId } : {})
          }
        },
        catalog
      );
      if (dotggCard) {
        const rbPrice = riftboundDotggService.extractRiftboundPriceByFinish(dotggCard, finish || 'Normale');
        const resolvedUnit = rbPrice.unitPrice > 0 ? rbPrice.unitPrice : (numPayloadPrice > 0 ? numPayloadPrice : 0);
        return {
          dotggId: dotggId || dotggCard.id || null,
          unitPrice: resolvedUnit,
          isEstimate: rbPrice.unitPrice > 0 ? Boolean(rbPrice.isEstimate) : false,
          priceSource: rbPrice.unitPrice > 0 ? (rbPrice.isEstimate ? 'dotgg_usd_est' : 'dotgg_cm') : null
        };
      }
    } catch (err) {
      console.error(`[DOTGG_CONFIRM_ERROR] code=${printedCode} msg=${err?.message || String(err)}`);
    }
    return {
      dotggId: dotggId || variantObj?.externalIds?.dotggId || null,
      unitPrice: numPayloadPrice > 0 ? numPayloadPrice : existingAvg,
      isEstimate: false,
      priceSource: numPayloadPrice > 0 ? 'client_payload' : null
    };
  }

  // Conferma Resoconto 1-Tap (supporta anche toggle 1-tap di Edizione e Lingua!)
  if (urlPath === '/api/scanner/confirm-variant' && req.method === 'POST') {
    if (!checkWriteAuth()) {
      sendJson(res, 401, {
        success: false,
        error: 'Sessione 2FA richiesta per salvare in inventario. Effettua il login nella scheda Config.'
      });
      return true;
    }

    try {
      const payload = await readJsonBody(req);
      const {
        clientOpId = null,
        inventoryId,
        id,
        key,
        variantId,
        slotId = null,
        cardId,
        name,
        setCode,
        code,
        rarity,
        finish = null,
        edition,
        artVariant = 'standard',
        scryfallId = null,
        dotggId = null,
        externalIds = null,
        blueprintId = null,
        cardtraderBlueprintId = null,
        price = null,
        language: rawLanguage = null,
        gameId = 'yugioh',
        expansion = '',
        imageUrl = '',
        imageUrlLarge = '',
        deltaQty,
        delta,
        roiSignature = null,
        updateLanguage = false,
        newLanguage = null,
        newCode = null,
        updateRarity = false,
        newRarity = null,
        updateArtVariant = false,
        newArtVariant = null,
        newBlueprintId = null,
        updatePrice = false,
        manualPrice = null,
        priceSource = null
      } = payload;

      if (clientOpId && store.hasProcessedOpId(clientOpId)) {
        sendJson(res, 200, {
          success: true,
          deduplicated: true,
          tursoSynced: true,
          clientOpId: String(clientOpId)
        });
        return true;
      }

      if (!variantId && !inventoryId && !id && !key && !name && !cardId) {
        sendJson(res, 400, { success: false, error: 'Identificativo carta o variantId mancante' });
        return true;
      }

      const rawDelta = deltaQty !== undefined ? deltaQty : (delta !== undefined ? delta : 1);
      const numDelta = Number(rawDelta) || 0;
      const norm = (v) => String(v || '').trim().toLowerCase();
      const normGame = (g) => normalizeCanonicalGameId(g);
      const canonicalGameId = normalizeCanonicalGameId(gameId);
      const language = normalizeCanonicalLanguage(rawLanguage, canonicalGameId);

      const findLegacyCardIndex = (cardsList) => {
        const targetId = inventoryId || id || key;
        const targetGame = gameId ? normGame(gameId) : '';
        const targetSet = norm(setCode || code);
        const targetRarity = norm(rarity);
        const targetEdition = norm(edition);
        const targetLang = norm(language);
        const targetCardId = norm(cardId);
        const targetName = norm(name);

        // a) Match esatto per id / inventoryId / key / variantId
        if (targetId) {
          const byId = cardsList.findIndex(
            (c) => String(c.id) === String(targetId) || c.inventoryId === targetId || c.key === targetId
          );
          if (byId >= 0) return byId;
        }
        if (variantId) {
          const byVarLang = cardsList.findIndex(
            (c) => c.variantId === variantId && (!targetLang || norm(c.language) === targetLang)
          );
          if (byVarLang >= 0) return byVarLang;
          const byVar = cardsList.findIndex((c) => c.variantId === variantId);
          if (byVar >= 0) return byVar;
        }

        if (!targetCardId && !targetName) return -1;

        const matchesCard = (c, { strictLangEdition }) => {
          if (targetGame) {
            const cGame = normGame(c.gameId || c.game);
            if (cGame && cGame !== targetGame) return false;
          }
          const cardMatch =
            (targetCardId && (norm(c.cardId) === targetCardId || norm(c.conceptId) === targetCardId || norm(c.passcode) === targetCardId)) ||
            (targetName && (norm(c.name) === targetName || norm(c.englishName) === targetName));
          if (!cardMatch) return false;
          if (targetSet) {
            const cSet = norm(c.setCode || c.code);
            if (cSet && cSet !== targetSet) return false;
          }
          if (targetRarity) {
            const cRarity = norm(c.rarity);
            if (cRarity && cRarity !== targetRarity) return false;
          }
          if (strictLangEdition) {
            if (targetEdition && norm(c.edition) !== targetEdition) return false;
            if (targetLang && norm(c.language) !== targetLang) return false;
          }
          return true;
        };

        // b) Match esatto per (gameId + setCode + rarity + edition + language) + (cardId || name)
        const exactIdx = cardsList.findIndex((c) => matchesCard(c, { strictLangEdition: true }));
        if (exactIdx >= 0) return exactIdx;

        // c) Match rilassato per (gameId + setCode + rarity) + (cardId || name) ignorando language ed edition
        return cardsList.findIndex((c) => matchesCard(c, { strictLangEdition: false }));
      };

      // Aggiornamento manuale prezzo protetto (priceSource: 'manual')
      if (updatePrice && manualPrice !== undefined && manualPrice !== null) {
        const parsedManualPrice = Number(String(manualPrice).replace(',', '.'));
        if (!Number.isFinite(parsedManualPrice) || parsedManualPrice < 0) {
          sendJson(res, 400, { success: false, error: 'Prezzo manuale non valido' });
          return true;
        }
        const finalPrice = Number(parsedManualPrice.toFixed(2));
        const finalSource = priceSource || 'manual';
        const nowIso = new Date().toISOString();

        const existingInv = store.findInventoryItem({
          inventoryId,
          id,
          key,
          variantId,
          slotId,
          code: code || setCode,
          cardId,
          name,
          setCode: setCode || code,
          rarity,
          finish,
          artVariant,
          edition,
          language,
          gameId: canonicalGameId
        });

        let storeOk = true;
        if (existingInv) {
          existingInv.price = finalPrice;
          existingInv.priceSource = finalSource;
          existingInv.updatedAt = nowIso;
          if (store._dirty?.inventory) {
            store._dirty.inventory.add(existingInv.inventoryId);
          }

          const catVariant = store.data.variants[existingInv.variantId];
          if (catVariant) {
            catVariant.priceCache = {
              ...(catVariant.priceCache || {}),
              marketAvgEur: finalPrice,
              priceSource: finalSource,
              updatedAt: nowIso,
              ttlExpiresAt: Date.now() + 365 * 24 * 60 * 60 * 1000
            };
            if (store._dirty?.variants) {
              store._dirty.variants.add(catVariant.variantId);
            }
          }
          await store.save();
          const storeFlush = await store.flushSave();
          storeOk = storeFlush?.ok !== false;
        }

        // Sincronizza sempre su Turso legacy portfolio (proiezione da four_level_store)
        const legacySync = await syncVariantsBatchToLegacyStores(ctx, []);
        const tursoSynced = Boolean(legacySync?.tursoSynced);
        const tursoError = legacySync?.tursoError || null;

        const finalSynced = Boolean(storeOk && tursoSynced);
        if (clientOpId && finalSynced) {
          store.recordProcessedOpId(clientOpId);
          await store.save();
          await store.flushSave();
        }

        sendJson(res, 200, {
          success: true,
          price: finalPrice,
          priceSource: finalSource,
          tursoSynced: finalSynced,
          ...(tursoError ? { tursoError } : {})
        });
        return true;
      }

      // Cambio lingua/codice set per carte già salvate
      if (updateLanguage && newLanguage) {
        const existingInv = store.findInventoryItem({
          inventoryId,
          id,
          key,
          variantId,
          slotId,
          code: code || setCode,
          cardId,
          name,
          setCode: setCode || code,
          rarity,
          finish,
          artVariant,
          edition,
          language,
          gameId: canonicalGameId
        });

        let updatedInv = null;
        let storeOk = true;
        if (existingInv) {
          updatedInv = store.updateInventoryLanguage(existingInv, {
            language: newLanguage,
            code: newCode || code || setCode
          });
          const storeFlush = await store.flushSave();
          storeOk = storeFlush?.ok !== false;
        }

        const current = ctx.getStoredPortfolio ? ctx.getStoredPortfolio() : { cards: [], wants: [] };
        const cards = Array.isArray(current.cards) ? current.cards.slice() : [];
        const wants = Array.isArray(current.wants) ? current.wants.slice() : [];
        const matchIdx = findLegacyCardIndex(cards);
        let updatedLegacy = null;
        let saved = null;

        if (matchIdx >= 0) {
          const nextCodeVal = newCode || cards[matchIdx].code || cards[matchIdx].setCode;
          updatedLegacy = {
            ...cards[matchIdx],
            language: newLanguage,
            ...(nextCodeVal ? { code: nextCodeVal, setCode: nextCodeVal } : {}),
            updatedAt: new Date().toISOString()
          };
          cards[matchIdx] = updatedLegacy;
          saved = await ctx.saveAllStores(cards, wants, new Date().toLocaleString('it-IT'), {
            forceReplace: true,
            allowShrink: false
          });
          if (saved?.tursoSynced !== false && typeof store.markLegacySynced === 'function') {
            await store.markLegacySynced(0, saved?.lastUpdated, saved?.lastUpdatedIso);
          }
        }

        if (!updatedInv && !updatedLegacy) {
          sendJson(res, 404, { success: false, error: 'Carta non trovata nell\'inventario utente' });
          return true;
        }

        const finalSynced = Boolean(storeOk && (saved ? saved.tursoSynced !== false : true));
        if (clientOpId && finalSynced) {
          store.recordProcessedOpId(clientOpId);
          await store.save();
          await store.flushSave();
        }

        sendJson(res, 200, {
          success: true,
          tursoSynced: finalSynced,
          ...(saved?.tursoError ? { tursoError: saved.tursoError } : {}),
          inventoryItem: updatedInv || updatedLegacy
        });
        return true;
      }

      // Aggiornamento rapido rarità e/o artVariant ('standard' <-> 'extended') per carte già salvate
      if ((updateRarity && newRarity) || ((updateArtVariant || newArtVariant) && (newArtVariant || artVariant))) {
        const oldVar = variantId ? store.data.variants[variantId] : null;
        if (oldVar) {
          const concept = store.data.concepts[oldVar.conceptId] || {};
          const slot = store.data.expansionSlots[oldVar.slotId] || {};
          const rawNewRarity = newRarity ? String(newRarity).trim() : '';
          const cleanNewRarity = (rawNewRarity && !/^\d+$/.test(rawNewRarity)) ? rawNewRarity : oldVar.rarity;
          const rawNextArt = newArtVariant || artVariant || oldVar.artVariant || 'standard';
          const nextArtVariant = String(rawNextArt).trim().toLowerCase() === 'extended' ? 'extended' : 'standard';
          const nextFinish = newRarity ? inferFinishFromRarity(cleanNewRarity) : oldVar.finish;
          const artOrRarityChanged = nextArtVariant !== (oldVar.artVariant || 'standard') || cleanNewRarity !== oldVar.rarity;
          const explicitBpId = newBlueprintId || cardtraderBlueprintId || blueprintId || null;
          const nextBpId = explicitBpId || (artOrRarityChanged ? null : oldVar.externalIds?.cardtraderBlueprintId);

          const up = store.upsertCatalogChain({
            game: oldVar.gameId,
            name: concept.localizedNames?.it || concept.canonicalName,
            englishName: concept.canonicalName,
            passcode: concept.passcode,
            hp: concept.hp,
            expansion: slot.setName,
            expansionCode: slot.setCode,
            collectorNumber: slot.collectorNumber,
            code: oldVar.printedCode,
            rarity: cleanNewRarity,
            finish: nextFinish,
            edition: edition || oldVar.edition,
            artVariant: nextArtVariant,
            imageUrl: concept.imageUrl,
            imageUrlLarge: concept.imageUrlLarge,
            blueprintId: nextBpId,
            cmMin: artOrRarityChanged ? 0 : (oldVar.priceCache?.cmMin || 0),
            cmTrend: artOrRarityChanged ? 0 : (oldVar.priceCache?.cmTrend || 0),
            ctMin: artOrRarityChanged ? 0 : (oldVar.priceCache?.ctMin || 0),
            ctTrend: artOrRarityChanged ? 0 : (oldVar.priceCache?.ctTrend || 0)
          });
          const newVar = up.variant;

          let commitRes = null;
          let movedQty = 1;
          if (newVar.variantId !== oldVar.variantId) {
            const existingInv = store.findInventoryItem({
              inventoryId,
              id,
              key,
              variantId: oldVar.variantId,
              language,
              gameId: oldVar.gameId
            });
            movedQty = Math.max(1, Number(existingInv?.quantity) || 1);
            const targetLang = existingInv?.language || language;
            store.addOrUpdateInventory({
              variantId: oldVar.variantId,
              language: targetLang,
              deltaQty: -movedQty,
              roiSignature: null
            });
            commitRes = store.addOrUpdateInventory({
              variantId: newVar.variantId,
              language: targetLang,
              deltaQty: movedQty,
              roiSignature
            });
          }

          // Refresh immediato priceCache su Turso per la nuova variante
          try {
            const live = await fetchLivePriceForVariant(ctx, {
              gameId: newVar.gameId,
              concept,
              slot,
              variant: newVar,
              language
            });
            if (live) {
              const { finalPrice: nextMarketAvg, priceWarning } = reconcileProviderPrices({
                ctTrend: live.ctTrend,
                ctConfidence: live.ctConfidence || (live.ctTrend > 0 ? 'medium' : 'none'),
                ctEditionMatched: live.ctEditionMatched,
                cmTrend: live.cmTrend,
                ebTrend: live.ebTrend
              });
              newVar.priceCache = {
                ...(newVar.priceCache || {}),
                cmMin: live.cmMin || 0,
                cmTrend: live.cmTrend || 0,
                cmIsEstimate: Boolean(live.cmIsEstimate),
                ctMin: live.ctMin || 0,
                ctTrend: live.ctTrend || 0,
                ctConfidence: live.ctConfidence || 'none',
                ebTrend: live.ebTrend || 0,
                marketAvgEur: nextMarketAvg,
                pricingVersion: PRICING_LOGIC_VERSION,
                ...(priceWarning ? { priceWarning } : {}),
                updatedAt: new Date().toISOString(),
                ttlExpiresAt: Date.now() + 24 * 60 * 60 * 1000
              };
              if (live.blueprintId) {
                newVar.externalIds = {
                  ...(newVar.externalIds || {}),
                  cardtraderBlueprintId: live.blueprintId
                };
              }
              store._dirty.variants.add(newVar.variantId);
            }
          } catch (err) {
            console.error(`[CT_ERROR] code=${newVar.printedCode || ''} msg=${err?.message || String(err)}`);
          }

          await store.save();
          const storeFlush = await store.flushSave();
          const storeOk = storeFlush?.ok !== false;

          const commonMeta = {
            name: concept.localizedNames?.it || concept.canonicalName,
            englishName: concept.canonicalName,
            expansion: slot.setName,
            expansionCode: slot.setCode || '',
            collectorNumber: slot.collectorNumber || '',
            passcode: concept.passcode || '',
            imageUrl: concept.imageUrl,
            imageUrlLarge: concept.imageUrlLarge
          };
          const legacySync = newVar.variantId !== oldVar.variantId
            ? await syncVariantsBatchToLegacyStores(ctx, [
                { enrichedVariant: { ...oldVar, ...commonMeta }, language, deltaQty: -movedQty },
                { enrichedVariant: { ...newVar, ...commonMeta }, language, deltaQty: movedQty }
              ])
            : await syncVariantToLegacyStores(ctx, { ...newVar, ...commonMeta }, language, 0);

          const finalSynced = Boolean(storeOk && legacySync.tursoSynced);
          if (clientOpId && finalSynced) {
            store.recordProcessedOpId(clientOpId);
            await store.save();
            await store.flushSave();
          }

          metaDeckRepository.invalidateRankingCache(oldVar.gameId);
          sendJson(res, 200, {
            success: true,
            variantId: newVar.variantId,
            rarity: newVar.rarity,
            artVariant: newVar.artVariant,
            priceCache: newVar.priceCache,
            externalIds: newVar.externalIds,
            tursoSynced: finalSynced,
            ...(legacySync.tursoError ? { tursoError: legacySync.tursoError } : {}),
            ...(commitRes || {})
          });
          return true;
        }
      }

      let variantObj = variantId ? store.data.variants[variantId] : null;

      if (variantObj && numDelta >= 0) {
        // Prepara e valida tutti i campi (inclusi gameId, artVariant, finish e lookup DotGG) PRIMA di mutare store.data
        let finalVariantId = variantId;
        const effectiveGameId = normalizeCanonicalGameId(variantObj.gameId || canonicalGameId);
        const rawReqRarity = rarity ? String(rarity).trim() : '';
        const cleanedReqRarity = (rawReqRarity && !/^\d+$/.test(rawReqRarity)) ? rawReqRarity : '';
        const requestedRarity = (effectiveGameId === 'riftbound' && cleanedReqRarity)
          ? (riftboundDotggService.normalizeRiftboundRarity(cleanedReqRarity) || cleanedReqRarity)
          : cleanedReqRarity;
        const safeArtInput = artVariant || 'standard';
        const requestedArtVariant = safeArtInput
          ? ((effectiveGameId === 'mtg' || effectiveGameId === 'riftbound')
            ? (String(safeArtInput).trim().toLowerCase() || 'standard')
            : (String(safeArtInput).trim().toLowerCase() === 'extended' ? 'extended' : 'standard'))
          : (variantObj.artVariant || 'standard');
        const requestedBpId = cardtraderBlueprintId || blueprintId || variantObj.externalIds?.cardtraderBlueprintId || null;
        const requestedScryfallId = scryfallId || variantObj.externalIds?.scryfallId || null;
        let requestedDotggId = dotggId || externalIds?.dotggId || variantObj.externalIds?.dotggId || null;
        const requestedFinish = normalizeCanonicalFinish(finish, effectiveGameId);
        const nextRarity = requestedRarity || variantObj.rarity;
        const nextFinish = requestedFinish || (effectiveGameId === 'riftbound'
          ? (riftboundDotggService.isRiftboundHigherRarity(nextRarity)
            ? 'Foil'
            : (normalizeCanonicalFinish(variantObj.finish, 'riftbound') || 'Normale'))
          : (requestedRarity && requestedRarity !== variantObj.rarity
            ? inferFinishFromRarity(nextRarity)
            : normalizeCanonicalFinish(variantObj.finish, effectiveGameId)));

        let rbPricing = null;
        if (effectiveGameId === 'riftbound') {
          rbPricing = await resolveRiftboundDotggPricingForConfirm({
            store,
            variantObj,
            name,
            code,
            setCode,
            dotggId: requestedDotggId,
            finish: nextFinish || 'Normale',
            payloadPrice: price
          });
          if (rbPricing.dotggId) requestedDotggId = rbPricing.dotggId;
        }

        const editionChanged = Boolean(edition && edition !== variantObj.edition);
        const rarityChanged = Boolean(requestedRarity && requestedRarity !== variantObj.rarity);
        const finishChanged = Boolean(requestedFinish && requestedFinish !== variantObj.finish);
        const artChanged = requestedArtVariant !== (variantObj.artVariant || 'standard');
        const bpChanged = Boolean(requestedBpId && requestedBpId !== variantObj.externalIds?.cardtraderBlueprintId);
        const scryChanged = Boolean(requestedScryfallId && requestedScryfallId !== variantObj.externalIds?.scryfallId);
        const dotggChanged = Boolean(requestedDotggId && requestedDotggId !== variantObj.externalIds?.dotggId);
        const rbPriceResolved = Boolean(
          effectiveGameId === 'riftbound' &&
          rbPricing &&
          rbPricing.unitPrice > 0 &&
          !(Number(variantObj.priceCache?.marketAvgEur || 0) > 0)
        );
        if (editionChanged || rarityChanged || finishChanged || artChanged || bpChanged || scryChanged || dotggChanged || rbPriceResolved) {
          const concept = store.data.concepts[variantObj.conceptId] || {};
          const slot = store.data.expansionSlots[variantObj.slotId] || {};
          const hasRbPrice = Boolean(effectiveGameId === 'riftbound' && rbPricing && rbPricing.unitPrice > 0);
          const up = store.upsertCatalogChain({
            game: variantObj.gameId,
            name: concept.localizedNames?.it || concept.canonicalName,
            englishName: concept.canonicalName,
            passcode: concept.passcode,
            hp: concept.hp,
            expansion: slot.setName,
            expansionCode: slot.setCode,
            collectorNumber: slot.collectorNumber,
            code: variantObj.printedCode,
            rarity: nextRarity,
            finish: nextFinish,
            edition: edition || variantObj.edition,
            artVariant: requestedArtVariant,
            imageUrl: concept.imageUrl,
            imageUrlLarge: concept.imageUrlLarge,
            blueprintId: requestedBpId,
            scryfallId: requestedScryfallId,
            dotggId: requestedDotggId,
            cmMin: hasRbPrice ? rbPricing.unitPrice : (artChanged ? 0 : (variantObj.priceCache?.cmMin || 0)),
            cmTrend: hasRbPrice ? rbPricing.unitPrice : (artChanged ? 0 : (variantObj.priceCache?.cmTrend || 0)),
            ...(hasRbPrice ? { cmIsEstimate: rbPricing.isEstimate, marketAvgEur: rbPricing.unitPrice } : {}),
            ...(hasRbPrice && rbPricing.priceSource ? { priceSource: rbPricing.priceSource } : {}),
            ctMin: artChanged ? 0 : (variantObj.priceCache?.ctMin || 0),
            ctTrend: artChanged ? 0 : (variantObj.priceCache?.ctTrend || 0)
          });
          variantObj = up.variant;
          finalVariantId = up.variant.variantId;
        }

        const commitRes = store.addOrUpdateInventory({
          variantId: finalVariantId,
          language,
          deltaQty: numDelta || 1,
          roiSignature
        });
        const storeFlush = await store.flushSave();
        const storeOk = storeFlush?.ok !== false;

        const concept = store.data.concepts[variantObj.conceptId] || {};
        const slot = store.data.expansionSlots[variantObj.slotId] || {};
        const legacySync = await syncVariantToLegacyStores(
          ctx,
          {
            ...variantObj,
            name: concept.localizedNames?.it || concept.canonicalName,
            englishName: concept.canonicalName,
            expansion: slot.setName,
            expansionCode: slot.setCode || '',
            collectorNumber: slot.collectorNumber || '',
            passcode: concept.passcode || '',
            imageUrl: concept.imageUrl,
            imageUrlLarge: concept.imageUrlLarge
          },
          language,
          numDelta || 1
        );

        const finalSynced = Boolean(storeOk && legacySync.tursoSynced);
        if (clientOpId && finalSynced) {
          store.recordProcessedOpId(clientOpId);
          await store.save();
          await store.flushSave();
        }

        metaDeckRepository.invalidateRankingCache(variantObj.gameId);
        const archetypeHint = buildLightweightArchetypeHint(store, concept, variantObj.gameId);

        sendJson(res, 200, {
          success: true,
          tursoSynced: finalSynced,
          ...(legacySync.tursoError ? { tursoError: legacySync.tursoError } : {}),
          ...commitRes,
          archetypeHint
        });
        return true;
      }

      // Ricerca progressiva tollerante sull'inventario utente (a: id/variantId/key, b: match esatto, c: match rilassato, d: match fisico)
      const existingInv = store.findInventoryItem({
        inventoryId,
        id,
        key,
        variantId,
        slotId,
        code: code || setCode,
        cardId,
        name,
        setCode: setCode || code,
        rarity,
        finish,
        artVariant,
        edition,
        language,
        gameId: canonicalGameId
      });

      if (existingInv) {
        const commitRes = store.adjustDirectInventory(existingInv, {
          deltaQty: numDelta,
          roiSignature
        });
        const storeFlush = await store.flushSave();
        const storeOk = storeFlush?.ok !== false;

        const concept = store.data.concepts[existingInv.conceptId] || {};
        const slot = store.data.expansionSlots[existingInv.slotId] || {};
        const catVariant = store.data.variants[existingInv.variantId] || {};
        const legacySync = await syncVariantToLegacyStores(
          ctx,
          {
            ...catVariant,
            gameId: normalizeCanonicalGameId(existingInv.gameId || catVariant.gameId || canonicalGameId),
            printedCode: catVariant.printedCode || existingInv.code || code || setCode || '',
            expansionCode: slot.setCode || '',
            collectorNumber: slot.collectorNumber || '',
            passcode: concept.passcode || '',
            rarity: catVariant.rarity || existingInv.rarity || rarity || 'Common',
            finish: catVariant.finish || existingInv.finish || 'Standard',
            edition: catVariant.edition || existingInv.edition || edition || '1st Edition',
            name: concept.localizedNames?.it || concept.canonicalName || existingInv.name || name || '',
            englishName: concept.canonicalName || existingInv.englishName || name || '',
            expansion: slot.setName || existingInv.expansion || expansion || '',
            imageUrl: concept.imageUrl || existingInv.imageUrl || imageUrl || '',
            imageUrlLarge: concept.imageUrlLarge || existingInv.imageUrlLarge || imageUrlLarge || ''
          },
          existingInv.language || language,
          numDelta
        );

        const finalSynced = Boolean(storeOk && legacySync.tursoSynced);
        if (clientOpId && finalSynced) {
          store.recordProcessedOpId(clientOpId);
          await store.save();
          await store.flushSave();
        }

        if (existingInv.gameId) {
          metaDeckRepository.invalidateRankingCache(existingInv.gameId);
        }
        const archetypeHint = existingInv.conceptId
          ? buildLightweightArchetypeHint(store, concept, existingInv.gameId)
          : null;

        sendJson(res, 200, {
          success: true,
          tursoSynced: finalSynced,
          ...(legacySync.tursoError ? { tursoError: legacySync.tursoError } : {}),
          ...commitRes,
          archetypeHint
        });
        return true;
      }

      // Fallback su portfolio legacy (Turso cards table) con la stessa cascata a -> b -> c
      const current = ctx.getStoredPortfolio ? ctx.getStoredPortfolio() : { cards: [], wants: [] };
      const cards = Array.isArray(current.cards) ? current.cards.slice() : [];
      const wants = Array.isArray(current.wants) ? current.wants.slice() : [];
      const matchIdx = findLegacyCardIndex(cards);

      if (matchIdx >= 0) {
        const nextQty = Math.max(0, (Number(cards[matchIdx].quantity) || 1) + numDelta);
        let updatedItem = null;
        if (nextQty === 0) {
          cards.splice(matchIdx, 1);
        } else {
          updatedItem = {
            ...cards[matchIdx],
            quantity: nextQty,
            updatedAt: new Date().toISOString()
          };
          cards[matchIdx] = updatedItem;
        }
        const saved = await ctx.saveAllStores(cards, wants, new Date().toLocaleString('it-IT'), {
          forceReplace: true,
          allowShrink: numDelta < 0
        });
        const tursoSynced = saved?.tursoSynced !== false;
        if (tursoSynced && typeof store.markLegacySynced === 'function') {
          await store.markLegacySynced(0, saved?.lastUpdated, saved?.lastUpdatedIso);
        }
        if (clientOpId && tursoSynced) {
          store.recordProcessedOpId(clientOpId);
          await store.save();
          await store.flushSave();
        }
        sendJson(res, 200, {
          success: true,
          tursoSynced,
          ...(saved?.tursoError ? { tursoError: saved.tursoError } : {}),
          inventoryItem: updatedItem
        });
        return true;
      }

      // Se ancora non esiste e delta > 0 con dati carta completi nel body, prepara/valida prima di creare la voce
      const resolvedCode = setCode || code || '';
      if (numDelta > 0 && (name || cardId) && resolvedCode) {
        const resolvedGame = canonicalGameId;
        const normalizedFinish = normalizeCanonicalFinish(finish, resolvedGame)
          || (resolvedGame === 'mtg' ? 'Non-Foil' : resolvedGame === 'riftbound' ? 'Normale' : 'Standard');
        const safeArtInput = artVariant || 'standard';
        const normalizedArt = (resolvedGame === 'mtg' || resolvedGame === 'riftbound')
          ? (String(safeArtInput).trim().toLowerCase() || 'standard')
          : (String(safeArtInput).trim().toLowerCase() === 'extended' ? 'extended' : 'standard');
        let resolvedDotggId = dotggId || externalIds?.dotggId || null;
        let rbPricing = null;
        if (resolvedGame === 'riftbound') {
          rbPricing = await resolveRiftboundDotggPricingForConfirm({
            store,
            variantObj: null,
            name: name || cardId,
            code: resolvedCode,
            setCode: resolvedCode,
            dotggId: resolvedDotggId,
            finish: normalizedFinish,
            payloadPrice: price
          });
          if (rbPricing.dotggId) resolvedDotggId = rbPricing.dotggId;
        }
        const hasRbPrice = Boolean(resolvedGame === 'riftbound' && rbPricing && rbPricing.unitPrice > 0);
        const up = store.upsertCatalogChain({
          game: resolvedGame,
          name: name || cardId,
          englishName: name || cardId,
          passcode: cardId || '',
          expansion: expansion || '',
          expansionCode: resolvedCode,
          code: resolvedCode,
          rarity: rarity || 'Common',
          finish: normalizedFinish,
          edition: edition || (resolvedGame === 'mtg' || resolvedGame === 'riftbound' ? 'Standard' : '1st Edition'),
          artVariant: normalizedArt,
          scryfallId: scryfallId || null,
          dotggId: resolvedDotggId,
          blueprintId: cardtraderBlueprintId || blueprintId || null,
          ...(hasRbPrice ? {
            cmMin: rbPricing.unitPrice,
            cmTrend: rbPricing.unitPrice,
            cmIsEstimate: rbPricing.isEstimate,
            marketAvgEur: rbPricing.unitPrice,
            ...(rbPricing.priceSource ? { priceSource: rbPricing.priceSource } : {})
          } : {}),
          language,
          imageUrl: String(imageUrl || '').replace(/^http:\/\//i, 'https://'),
          imageUrlLarge: String(imageUrlLarge || imageUrl || '').replace(/^http:\/\//i, 'https://')
        });
        const createdVariant = up.variant;
        const commitRes = store.addOrUpdateInventory({
          variantId: createdVariant.variantId,
          language,
          deltaQty: numDelta,
          roiSignature
        });
        const storeFlush = await store.flushSave();
        const storeOk = storeFlush?.ok !== false;

        const concept = store.data.concepts[createdVariant.conceptId] || {};
        const slot = store.data.expansionSlots[createdVariant.slotId] || {};
        const legacySync = await syncVariantToLegacyStores(
          ctx,
          {
            ...createdVariant,
            name: concept.localizedNames?.it || concept.canonicalName || name,
            englishName: concept.canonicalName || name,
            expansion: slot.setName || expansion || '',
            expansionCode: slot.setCode || '',
            collectorNumber: slot.collectorNumber || '',
            passcode: concept.passcode || '',
            imageUrl: concept.imageUrl || imageUrl || '',
            imageUrlLarge: concept.imageUrlLarge || imageUrlLarge || ''
          },
          language,
          numDelta
        );

        const finalSynced = Boolean(storeOk && legacySync.tursoSynced);
        if (clientOpId && finalSynced) {
          store.recordProcessedOpId(clientOpId);
          await store.save();
          await store.flushSave();
        }

        metaDeckRepository.invalidateRankingCache(resolvedGame);
        sendJson(res, 200, {
          success: true,
          created: true,
          tursoSynced: finalSynced,
          ...(legacySync.tursoError ? { tursoError: legacySync.tursoError } : {}),
          ...commitRes
        });
        return true;
      }

      sendJson(res, 404, { success: false, error: 'Carta non trovata nell\'inventario utente' });
      return true;
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  // Conferma Cumulativa Raffica (1-Tap su N carte pronte in coda!)
  if (urlPath === '/api/scanner/confirm-batch' && req.method === 'POST') {
    if (!checkWriteAuth()) {
      sendJson(res, 401, {
        success: false,
        error: 'Sessione 2FA richiesta per salvare la raffica in inventario. Effettua il login nella scheda Config.'
      });
      return true;
    }

    try {
      const payload = await readJsonBody(req);
      const items = Array.isArray(payload.items) ? payload.items : [];
      if (items.length === 0) {
        sendJson(res, 400, { success: false, error: 'Nessuna carta nella coda da confermare.' });
        return true;
      }

      let savedCount = 0;
      const results = [];
      const legacyEntries = [];
      const preparedEntries = [];

      // Fase 1: prepara e valida tutte le voci (incluso lookup DotGG Riftbound) PRIMA di mutare store.data
      for (const entry of items) {
        const {
          variantId,
          edition,
          rarity,
          finish = null,
          artVariant = 'standard',
          scryfallId = null,
          dotggId = null,
          externalIds = null,
          blueprintId = null,
          cardtraderBlueprintId = null,
          gameId = null,
          price = null,
          code = null,
          setCode = null,
          language = 'Italiano (ITA)',
          deltaQty = 1,
          roiSignature = null
        } = entry || {};
        if (!variantId) continue;

        const variantObj = store.data.variants[variantId];
        if (!variantObj) continue;

        const effectiveGameId = normalizeCanonicalGameId(variantObj.gameId || gameId || 'yugioh');
        const rawReqRarity = rarity ? String(rarity).trim() : '';
        const cleanedReqRarity = (rawReqRarity && !/^\d+$/.test(rawReqRarity)) ? rawReqRarity : '';
        const requestedRarity = (effectiveGameId === 'riftbound' && cleanedReqRarity)
          ? (riftboundDotggService.normalizeRiftboundRarity(cleanedReqRarity) || cleanedReqRarity)
          : cleanedReqRarity;
        const safeArtInput = artVariant || 'standard';
        const requestedArtVariant = safeArtInput
          ? ((effectiveGameId === 'mtg' || effectiveGameId === 'riftbound')
            ? (String(safeArtInput).trim().toLowerCase() || 'standard')
            : (String(safeArtInput).trim().toLowerCase() === 'extended' ? 'extended' : 'standard'))
          : (variantObj.artVariant || 'standard');
        const requestedBpId = cardtraderBlueprintId || blueprintId || variantObj.externalIds?.cardtraderBlueprintId || null;
        const requestedScryfallId = scryfallId || variantObj.externalIds?.scryfallId || null;
        let requestedDotggId = dotggId || externalIds?.dotggId || variantObj.externalIds?.dotggId || null;
        const requestedFinish = normalizeCanonicalFinish(finish, effectiveGameId);
        const nextRarity = requestedRarity || variantObj.rarity;
        const nextFinish = requestedFinish || (effectiveGameId === 'riftbound'
          ? (riftboundDotggService.isRiftboundHigherRarity(nextRarity)
            ? 'Foil'
            : (normalizeCanonicalFinish(variantObj.finish, 'riftbound') || 'Normale'))
          : (requestedRarity && requestedRarity !== variantObj.rarity
            ? inferFinishFromRarity(nextRarity)
            : normalizeCanonicalFinish(variantObj.finish, effectiveGameId)));

        let rbPricing = null;
        if (effectiveGameId === 'riftbound') {
          rbPricing = await resolveRiftboundDotggPricingForConfirm({
            store,
            variantObj,
            code,
            setCode,
            dotggId: requestedDotggId,
            finish: nextFinish || 'Normale',
            payloadPrice: price
          });
          if (rbPricing.dotggId) requestedDotggId = rbPricing.dotggId;
        }

        preparedEntries.push({
          variantObj,
          variantId,
          effectiveGameId,
          edition,
          requestedRarity,
          nextRarity,
          requestedFinish,
          nextFinish,
          requestedArtVariant,
          requestedBpId,
          requestedScryfallId,
          requestedDotggId,
          rbPricing,
          language,
          deltaQty,
          roiSignature
        });
      }

      // Fase 2: mutazioni atomiche in memoria dopo preparazione completa
      for (const prep of preparedEntries) {
        let variantObj = prep.variantObj;
        let finalVariantId = prep.variantId;
        const editionChanged = Boolean(prep.edition && prep.edition !== variantObj.edition);
        const rarityChanged = Boolean(prep.requestedRarity && prep.requestedRarity !== variantObj.rarity);
        const finishChanged = Boolean(prep.requestedFinish && prep.requestedFinish !== variantObj.finish);
        const artChanged = prep.requestedArtVariant !== (variantObj.artVariant || 'standard');
        const bpChanged = Boolean(prep.requestedBpId && prep.requestedBpId !== variantObj.externalIds?.cardtraderBlueprintId);
        const scryChanged = Boolean(prep.requestedScryfallId && prep.requestedScryfallId !== variantObj.externalIds?.scryfallId);
        const dotggChanged = Boolean(prep.requestedDotggId && prep.requestedDotggId !== variantObj.externalIds?.dotggId);
        const rbPriceResolved = Boolean(
          prep.effectiveGameId === 'riftbound' &&
          prep.rbPricing &&
          prep.rbPricing.unitPrice > 0 &&
          !(Number(variantObj.priceCache?.marketAvgEur || 0) > 0)
        );
        if (editionChanged || rarityChanged || finishChanged || artChanged || bpChanged || scryChanged || dotggChanged || rbPriceResolved) {
          const concept = store.data.concepts[variantObj.conceptId] || {};
          const slot = store.data.expansionSlots[variantObj.slotId] || {};
          const hasRbPrice = Boolean(prep.effectiveGameId === 'riftbound' && prep.rbPricing && prep.rbPricing.unitPrice > 0);
          const up = store.upsertCatalogChain({
            game: variantObj.gameId,
            name: concept.localizedNames?.it || concept.canonicalName,
            englishName: concept.canonicalName,
            passcode: concept.passcode,
            hp: concept.hp,
            expansion: slot.setName,
            expansionCode: slot.setCode,
            collectorNumber: slot.collectorNumber,
            code: variantObj.printedCode,
            rarity: prep.nextRarity,
            finish: prep.nextFinish,
            edition: prep.edition || variantObj.edition,
            artVariant: prep.requestedArtVariant,
            imageUrl: concept.imageUrl,
            imageUrlLarge: concept.imageUrlLarge,
            blueprintId: prep.requestedBpId,
            scryfallId: prep.requestedScryfallId,
            dotggId: prep.requestedDotggId,
            cmMin: hasRbPrice ? prep.rbPricing.unitPrice : (artChanged ? 0 : (variantObj.priceCache?.cmMin || 0)),
            cmTrend: hasRbPrice ? prep.rbPricing.unitPrice : (artChanged ? 0 : (variantObj.priceCache?.cmTrend || 0)),
            ...(hasRbPrice ? { cmIsEstimate: prep.rbPricing.isEstimate, marketAvgEur: prep.rbPricing.unitPrice } : {}),
            ...(hasRbPrice && prep.rbPricing.priceSource ? { priceSource: prep.rbPricing.priceSource } : {}),
            ctMin: artChanged ? 0 : (variantObj.priceCache?.ctMin || 0),
            ctTrend: artChanged ? 0 : (variantObj.priceCache?.ctTrend || 0)
          });
          variantObj = up.variant;
          finalVariantId = up.variant.variantId;
        }

        const commitRes = store.addOrUpdateInventory({
          variantId: finalVariantId,
          language: prep.language,
          deltaQty: Number(prep.deltaQty) || 1,
          roiSignature: prep.roiSignature
        });

        const concept = store.data.concepts[variantObj.conceptId] || {};
        const slot = store.data.expansionSlots[variantObj.slotId] || {};
        legacyEntries.push({
          enrichedVariant: {
            ...variantObj,
            name: concept.localizedNames?.it || concept.canonicalName,
            englishName: concept.canonicalName,
            expansion: slot.setName,
            imageUrl: concept.imageUrl,
            imageUrlLarge: concept.imageUrlLarge
          },
          language: prep.language,
          deltaQty: Number(prep.deltaQty) || 1
        });

        savedCount += Number(prep.deltaQty) || 1;
        results.push({ variantId: finalVariantId, ...commitRes });
      }

      await store.flushSave();
      const legacySync = await syncVariantsBatchToLegacyStores(ctx, legacyEntries);

      metaDeckRepository.invalidateRankingCache();

      sendJson(res, 200, {
        success: true,
        tursoSynced: legacySync.tursoSynced,
        ...(legacySync.tursoError ? { tursoError: legacySync.tursoError } : {}),
        savedCount,
        distinctCommitted: results.length,
        results
      });
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  sendJson(res, 404, { success: false, error: 'Endpoint non trovato' });
  return true;
}

module.exports = { handleScannerRequest, getLanIpAddresses, getStore, hydrateGeminiKeyFromDb, normalizeCanonicalGameId };
