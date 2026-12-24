/**
 * DotGG Public API Service for Riftbound TCG (Pure JS, zero npm dependencies).
 *
 * Endpoints used:
 * - getsets?game=riftbound
 * - getcards?game=riftbound
 * - popular_decks?game=riftbound
 * - getdecks?game=riftbound&rq={"page":1}
 * - getcardprices?game=riftbound&cardid={id}
 */

const https = require('https');
const dbClient = require('../db/client');

const DOTGG_BASE = 'https://api.dotgg.gg/cgfw';
const DOTGG_HEADERS = {
  'User-Agent': 'CardVaultTCG/1.0',
  Accept: 'application/json'
};
const DOTGG_TIMEOUT_MS = 10000;

const TTL_CATALOG_MS = 24 * 60 * 60 * 1000; // 24h
const TTL_DECKS_MS = 6 * 60 * 60 * 1000; // 6h
const TTL_PRICES_MS = 12 * 60 * 60 * 1000; // 12h

const RIFTBOUND_RARITIES = [
  'Common',
  'Uncommon',
  'Rare',
  'Epic',
  'Alternate Art',
  'Overnumbered',
  'Showcase'
];

const RIFTBOUND_HIGHER_RARITIES = new Set([
  'Rare',
  'Epic',
  'Alternate Art',
  'Overnumbered',
  'Showcase',
  'Signed'
]);

function normalizeRiftboundRarity(rawRarity) {
  const s = String(rawRarity || '').trim().toLowerCase();
  if (!s) return '';
  if (
    s === 'alt art' ||
    s === 'alt' ||
    s === 'alternate' ||
    s === 'alternative' ||
    s === 'alternate art' ||
    s.includes('alt art') ||
    s.includes('alternate') ||
    s.includes('alternative')
  ) {
    return 'Alternate Art';
  }
  if (s === 'overnumber' || s === 'overnumbered' || s.includes('overnumber')) {
    return 'Overnumbered';
  }
  if (s === 'showcase' || s.includes('showcase')) return 'Showcase';
  if (s === 'signed' || s.includes('signed')) return 'Signed';
  if (s === 'epic' || s.includes('epic')) return 'Epic';
  if (s === 'uncommon' || s.includes('uncommon')) return 'Uncommon';
  if (s === 'common' || s.includes('common')) return 'Common';
  if (s === 'rare' || s.includes('rare')) return 'Rare';
  return String(rawRarity || '').trim();
}

function isRiftboundHigherRarity(rarity) {
  return RIFTBOUND_HIGHER_RARITIES.has(normalizeRiftboundRarity(rarity));
}

const memCache = {
  sets: null, // { data, expiresAt, fetchedAt }
  cards: null, // { data, expiresAt, fetchedAt }
  catalog: null, // { value, expiresAt }
  decks: new Map(), // key -> { data, expiresAt, fetchedAt }
  cardPrices: new Map() // cardId -> { data, expiresAt, fetchedAt }
};

function normalizeRiftboundName(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/\s+-\s+/g, ' ')
    .replace(/,\s+/g, ' ')
    .replace(/:\s+/g, ' ')
    .replace(/['’`]/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function fetchDotggJson(url) {
  return new Promise((resolve) => {
    try {
      const req = https.get(url, { headers: DOTGG_HEADERS }, (res) => {
        let body = '';
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          if (res.statusCode && res.statusCode >= 400) {
            return resolve(null);
          }
          try {
            resolve(JSON.parse(body));
          } catch (_) {
            resolve(null);
          }
        });
      });
      req.setTimeout(DOTGG_TIMEOUT_MS, () => {
        req.destroy();
        resolve(null);
      });
      req.on('error', () => resolve(null));
    } catch (_) {
      resolve(null);
    }
  });
}

async function fetchWithCache({ memSlot, kvKey, ttlMs, url, validate }) {
  const now = Date.now();
  if (memSlot && memSlot.data && memSlot.expiresAt > now) {
    return memSlot.data;
  }

  let kvEntry = null;
  try {
    kvEntry = await dbClient.getKv(kvKey);
    if (kvEntry && kvEntry.data && Number(kvEntry.expiresAt) > now) {
      return kvEntry.data;
    }
  } catch (_) {}

  const fresh = await fetchDotggJson(url);
  const isValid = fresh && (typeof validate !== 'function' || validate(fresh));
  if (isValid) {
    const entry = {
      data: fresh,
      fetchedAt: now,
      expiresAt: now + ttlMs
    };
    try {
      await dbClient.setKv(kvKey, entry);
    } catch (_) {}
    return fresh;
  }

  // Fallback to expired cache on error / 429
  if (memSlot && memSlot.data) {
    return memSlot.data;
  }
  if (kvEntry && kvEntry.data) {
    return kvEntry.data;
  }
  return null;
}

function stripHtmlAndDecode(raw) {
  return String(raw || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s+/g, '\n')
    .trim();
}

function extractKeywordsFromEffect(effectText) {
  const keywords = [];
  const seen = new Set();
  const re = /\[([^\]]+)\]/g;
  let m;
  while ((m = re.exec(effectText)) !== null) {
    const kw = String(m[1] || '').trim();
    if (kw && !seen.has(kw.toLowerCase())) {
      seen.add(kw.toLowerCase());
      keywords.push(kw);
    }
  }
  return keywords;
}

function extractRuneCostTokens(effectText) {
  const tokens = [];
  const re = /:rb_rune_([a-z0-9_]+):/gi;
  let m;
  while ((m = re.exec(effectText)) !== null) {
    const domain = String(m[1] || '').trim().toLowerCase();
    if (domain) tokens.push(domain);
  }
  return tokens;
}

function toNum(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function normalizeRiftboundCard(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const rawEffect = String(raw.effect || '');
  const cleanEffect = stripHtmlAndDecode(rawEffect);
  const keywords = extractKeywordsFromEffect(cleanEffect);
  const runeCostTokens = extractRuneCostTokens(rawEffect);
  const types = Array.isArray(raw.type)
    ? raw.type.map((t) => String(t || '').trim()).filter(Boolean)
    : raw.type
      ? [String(raw.type).trim()]
      : [];
  const domains = Array.isArray(raw.color)
    ? raw.color.map((c) => String(c || '').trim()).filter(Boolean)
    : [];
  const tags = Array.isArray(raw.tags)
    ? raw.tags.map((t) => String(t || '').trim()).filter(Boolean)
    : [];

  return {
    id: String(raw.id || '').trim(),
    slug: String(raw.slug || '').trim(),
    name: String(raw.name || '').trim(),
    nameNormal: String(raw.name_normal || raw.name || '').trim(),
    normalizedName: normalizeRiftboundName(raw.name_normal || raw.name || ''),
    effect: cleanEffect,
    rawEffect,
    flavor: stripHtmlAndDecode(raw.flavor || ''),
    keywords,
    runeCostTokens,
    domains,
    cost: raw.cost !== undefined && raw.cost !== null && raw.cost !== '' ? Number(raw.cost) : null,
    power: raw.power !== undefined && raw.power !== null && raw.power !== '' ? Number(raw.power) : null,
    might: raw.might !== undefined && raw.might !== null && raw.might !== '' ? Number(raw.might) : null,
    mightBonus: raw.mightBonus !== undefined && raw.mightBonus !== null && raw.mightBonus !== '' ? Number(raw.mightBonus) : null,
    type: types,
    supertype: String(raw.supertype || '').trim(),
    tags,
    setName: String(raw.set_name || '').trim(),
    rarity: normalizeRiftboundRarity(raw.rarity) || String(raw.rarity || '').trim(),
    imageUrl: String(raw.image || '').trim(),
    imageUrlLarge: String(raw.image || '').trim(),
    imageBackUrl: String(raw.image_back || '').trim(),
    hasBack: raw.hasback === '1' || raw.hasback === 1 || raw.hasback === true,
    promo: raw.promo === '1' || raw.promo === 1 || raw.promo === true,
    banned: raw.banned === '1' || raw.banned === 1 || raw.banned === true,
    errata: String(raw.errata || '').trim(),
    spoiler: raw.spoiler === '1' || raw.spoiler === 1 || raw.spoiler === true,
    hasNormal: raw.hasNormal !== undefined ? String(raw.hasNormal) : '',
    hasFoil: raw.hasFoil !== undefined ? String(raw.hasFoil) : '',
    cmPrice: toNum(raw.cmPrice),
    cmFoilPrice: toNum(raw.cmFoilPrice),
    usdPrice: toNum(raw.price),
    usdFoilPrice: toNum(raw.foilPrice),
    cmUrl: String(raw.cmurl || '').trim(),
    cmId: String(raw.cmid || '').trim()
  };
}

function normalizeFinishTarget(finish) {
  const f = String(finish || '').trim().toLowerCase();
  if (
    f &&
    !f.includes('non-foil') &&
    !f.includes('nonfoil') &&
    !f.includes('normale') &&
    !f.includes('standard') &&
    f.includes('foil')
  ) {
    return 'foil';
  }
  return 'nonfoil';
}

/**
 * Extracts EUR price from a DotGG Riftbound card.
 * Note: Do NOT ignore cmPrice when hasNormal === "0" (e.g. SFD-029 has cmPrice="7.50" while hasNormal="0").
 */
function extractRiftboundPriceByFinish(card, finish = 'nonfoil') {
  if (!card || typeof card !== 'object') {
    return { unitPrice: 0, eurPrice: 0, isEstimate: false, sourceFinish: null };
  }
  const target = normalizeFinishTarget(finish);
  const higherRarity = isRiftboundHigherRarity(card.rarity);
  const cmPrice = toNum(card.cmPrice);
  const cmFoilPrice = toNum(card.cmFoilPrice);
  const usdPrice = toNum(card.usdPrice ?? card.price);
  const usdFoilPrice = toNum(card.usdFoilPrice ?? card.foilPrice);
  const usdToEur = (v) => (v > 0 ? Number((v * 0.92).toFixed(2)) : 0);

  if (target === 'foil' || higherRarity) {
    if (cmFoilPrice > 0) {
      const p = Number(cmFoilPrice.toFixed(2));
      return { unitPrice: p, eurPrice: p, isEstimate: false, sourceFinish: 'foil' };
    }
    if (higherRarity && cmPrice > 0) {
      const p = Number(cmPrice.toFixed(2));
      return { unitPrice: p, eurPrice: p, isEstimate: false, sourceFinish: 'nonfoil' };
    }
    const estFoil = usdToEur(usdFoilPrice);
    if (estFoil > 0) {
      return { unitPrice: estFoil, eurPrice: estFoil, isEstimate: true, sourceFinish: 'foil' };
    }
    if (higherRarity) {
      const estUsd = usdToEur(usdPrice);
      if (estUsd > 0) {
        return { unitPrice: estUsd, eurPrice: estUsd, isEstimate: true, sourceFinish: 'nonfoil' };
      }
    }
    return { unitPrice: 0, eurPrice: 0, isEstimate: false, sourceFinish: null };
  }

  // Normale / nonfoil (Common / Uncommon)
  if (cmPrice > 0) {
    const p = Number(cmPrice.toFixed(2));
    return { unitPrice: p, eurPrice: p, isEstimate: false, sourceFinish: 'nonfoil' };
  }
  const estUsd = usdToEur(usdPrice);
  if (estUsd > 0) {
    return { unitPrice: estUsd, eurPrice: estUsd, isEstimate: true, sourceFinish: 'nonfoil' };
  }
  return { unitPrice: 0, eurPrice: 0, isEstimate: false, sourceFinish: null };
}

async function getSets() {
  const data = await fetchWithCache({
    memSlot: memCache.sets,
    kvKey: 'riftbound_dotgg_sets',
    ttlMs: TTL_CATALOG_MS,
    url: `${DOTGG_BASE}/getsets?game=riftbound`,
    validate: (d) => Array.isArray(d) && d.length > 0
  });
  if (Array.isArray(data)) {
    memCache.sets = { data, fetchedAt: Date.now(), expiresAt: Date.now() + TTL_CATALOG_MS };
    return data;
  }
  return [];
}

async function getRawCards() {
  const data = await fetchWithCache({
    memSlot: memCache.cards,
    kvKey: 'riftbound_dotgg_cards',
    ttlMs: TTL_CATALOG_MS,
    url: `${DOTGG_BASE}/getcards?game=riftbound`,
    validate: (d) => Array.isArray(d) && d.length > 0
  });
  if (Array.isArray(data)) {
    memCache.cards = { data, fetchedAt: Date.now(), expiresAt: Date.now() + TTL_CATALOG_MS };
    return data;
  }
  return [];
}

async function getCatalog() {
  const now = Date.now();
  if (memCache.catalog && memCache.catalog.expiresAt > now) {
    return memCache.catalog.value;
  }

  const [sets, rawCards] = await Promise.all([getSets(), getRawCards()]);
  const cards = [];
  const byId = new Map();
  const byExactId = { base: new Map(), alt: new Map() };
  const byNormalizedName = new Map();
  const legends = [];

  for (const raw of rawCards) {
    const card = normalizeRiftboundCard(raw);
    if (!card || !card.id) continue;
    const upperId = card.id.toUpperCase();
    cards.push(card);
    byId.set(upperId, card);
    if (isAltPrint(card)) {
      byExactId.alt.set(upperId, card);
    } else {
      byExactId.base.set(upperId, card);
    }
    if (card.normalizedName) {
      if (!byNormalizedName.has(card.normalizedName)) {
        byNormalizedName.set(card.normalizedName, []);
      }
      byNormalizedName.get(card.normalizedName).push(card);
    }
    if (card.type.some((t) => t.toLowerCase() === 'legend')) {
      legends.push(card);
    }
  }

  const value = { sets, cards, byId, byExactId, byNormalizedName, legends };
  if (cards.length > 0) {
    memCache.catalog = { value, expiresAt: now + TTL_CATALOG_MS };
  }
  return value;
}

function hasLetterSuffixId(rawId) {
  const idStr = String(rawId || '').trim().toUpperCase();
  if (!idStr) return false;
  const numPart = idStr.includes('-') ? idStr.split('-').slice(1).join('-') : idStr;
  return /\d+[A-Z]+$/i.test(numPart);
}

function isAltPrint(card) {
  if (!card || typeof card !== 'object') return false;
  if (hasLetterSuffixId(card.id) || hasLetterSuffixId(card.collectorNumber)) {
    return true;
  }
  const rar = normalizeRiftboundRarity(card.rarity).toLowerCase();
  return (
    rar === 'alternate art' ||
    rar === 'overnumbered' ||
    rar === 'showcase' ||
    rar === 'signed' ||
    Boolean(card.promo)
  );
}

const isRiftboundAltPrinting = isAltPrint;

function withResolvedRiftboundImages(card, { forceBaseId = null } = {}) {
  if (!card) return null;
  let img = String(card.imageUrl || '').trim();
  if (forceBaseId) {
    const cleanBase = String(forceBaseId).trim().toUpperCase().replace(/^([A-Z0-9]+-\d+)[A-Z]+$/i, '$1');
    if (cleanBase) {
      if (!img || new RegExp(`/${cleanBase}[A-Z]+\\.webp`, 'i').test(img)) {
        img = `https://static.dotgg.gg/riftbound/cards/${cleanBase}.webp`;
      }
    }
  }
  return {
    ...card,
    imageUrl: img,
    imageUrlLarge: img
  };
}

function isCardCoherentWithItemVariant(card, item) {
  if (!card || !item) return true;
  const targetArt = String(item.artVariant || '').trim().toLowerCase();
  const targetRar = normalizeRiftboundRarity(item.rarity).toLowerCase();
  const rawCode = String(item.code || item.printedCode || item.id || '').trim().toUpperCase();
  const wantsAlt =
    (targetArt && targetArt !== 'standard' && targetArt !== 'normal') ||
    hasLetterSuffixId(rawCode) ||
    targetRar === 'alternate art' ||
    targetRar === 'overnumbered' ||
    targetRar === 'showcase' ||
    targetRar === 'signed';
  const cardIsAlt = isAltPrint(card);
  if (!wantsAlt) {
    return !cardIsAlt;
  }
  if (!cardIsAlt) return false;
  const cardTreatment = deriveRiftboundTreatment(card, card.id).artVariant;
  if (targetArt && targetArt !== 'standard' && targetArt !== 'normal') {
    return cardTreatment === targetArt;
  }
  if (targetRar) {
    return normalizeRiftboundRarity(card.rarity).toLowerCase() === targetRar;
  }
  return true;
}

/**
 * Matches a local inventory item to a DotGG card.
 * Strictly separates base prints (e.g. RAD-137) from alt prints (e.g. RAD-137A).
 */
function findCardByInventoryItem(item, catalog) {
  if (!item || !catalog) return null;
  const rawCode = String(item.code || item.printedCode || item.id || '').trim().toUpperCase();
  const baseCode = rawCode.replace(/^([A-Z0-9]+-\d+)[A-Z]+$/i, '$1');
  const codeHasLetterSuffix = hasLetterSuffixId(rawCode);
  const dotggId = String(item.externalIds?.dotggId || '').trim().toUpperCase();
  const artVar = String(item.artVariant || '').trim().toLowerCase();
  const itemRarity = normalizeRiftboundRarity(item.rarity).toLowerCase();
  const isSpecialRarity =
    itemRarity === 'alternate art' ||
    itemRarity === 'showcase' ||
    itemRarity === 'overnumbered' ||
    itemRarity === 'signed';
  const wantsAlt =
    codeHasLetterSuffix ||
    isSpecialRarity ||
    (artVar !== '' && artVar !== 'standard' && artVar !== 'normal');

  const baseMap = catalog.byExactId?.base || catalog.byId;
  const altMap = catalog.byExactId?.alt || catalog.byId;

  if (!wantsAlt) {
    // 1a. Exact base code match with isAltPrint === false
    if (baseCode && baseMap.has(baseCode)) {
      const hit = baseMap.get(baseCode);
      if (!isAltPrint(hit)) return withResolvedRiftboundImages(hit, { forceBaseId: baseCode });
    }
    // 1b. dotggId in baseMap
    if (dotggId && baseMap.has(dotggId)) {
      const hit = baseMap.get(dotggId);
      if (!isAltPrint(hit)) return withResolvedRiftboundImages(hit, { forceBaseId: hit.id });
    }
  } else {
    // 1c. Alt print requested or code ends with letter suffix (e.g. RAD-137A)
    if (rawCode && codeHasLetterSuffix && altMap.has(rawCode)) {
      return withResolvedRiftboundImages(altMap.get(rawCode));
    }
    if (baseCode && altMap.has(`${baseCode}A`)) {
      const hit = altMap.get(`${baseCode}A`);
      if (isCardCoherentWithItemVariant(hit, item)) {
        return withResolvedRiftboundImages(hit);
      }
    }
    if (dotggId && altMap.has(dotggId)) {
      const hit = altMap.get(dotggId);
      if (isCardCoherentWithItemVariant(hit, item)) {
        return withResolvedRiftboundImages(hit);
      }
    }
  }

  // Priority 2: normalizedName across all printings, strictly filtered by isAltPrint
  const setPrefix = String(item.setCode || (rawCode.includes('-') ? rawCode.split('-')[0] : '') || '').trim().toUpperCase();
  const candidateNames = [item.englishName, item.canonicalName, item.name].filter(Boolean);
  for (const nm of candidateNames) {
    const norm = normalizeRiftboundName(nm);
    if (norm && catalog.byNormalizedName.has(norm)) {
      let pool = catalog.byNormalizedName.get(norm);
      if (setPrefix) {
        const inSet = pool.filter((c) => String(c.id || '').toUpperCase().startsWith(`${setPrefix}-`));
        if (inSet.length > 0) pool = inSet;
      }

      if (!wantsAlt) {
        const baseMatches = pool.filter((c) => !isAltPrint(c));
        if (baseMatches.length > 0) {
          const exactBase = baseCode ? baseMatches.find((c) => c.id.toUpperCase() === baseCode) : null;
          const chosen = exactBase || baseMatches[0];
          return withResolvedRiftboundImages(chosen, { forceBaseId: baseCode || chosen.id });
        }
      } else {
        const altMatches = pool.filter((c) => isAltPrint(c));
        if (altMatches.length > 0) {
          const coherent = altMatches.filter((c) => isCardCoherentWithItemVariant(c, item));
          return withResolvedRiftboundImages(coherent[0] || altMatches[0]);
        }
      }
    }
  }

  if (!wantsAlt && baseCode && catalog.byId.has(baseCode)) {
    const hit = catalog.byId.get(baseCode);
    if (!isAltPrint(hit)) return withResolvedRiftboundImages(hit, { forceBaseId: baseCode });
  }
  return null;
}

async function getMetaDecks({ pages = 2 } = {}) {
  const numPages = Math.max(1, Math.min(4, Number(pages) || 2));
  const popularKey = 'riftbound_dotgg_popular_decks';
  const popularPromise = fetchWithCache({
    memSlot: memCache.decks.get(popularKey),
    kvKey: popularKey,
    ttlMs: TTL_DECKS_MS,
    url: `${DOTGG_BASE}/popular_decks?game=riftbound`,
    validate: (d) => d && Array.isArray(d.decks)
  }).then((res) => {
    if (res) {
      memCache.decks.set(popularKey, { data: res, fetchedAt: Date.now(), expiresAt: Date.now() + TTL_DECKS_MS });
    }
    return Array.isArray(res?.decks) ? res.decks : [];
  });

  const pagePromises = [];
  for (let p = 1; p <= numPages; p++) {
    const rq = encodeURIComponent(JSON.stringify({ page: p }));
    const pk = `riftbound_dotgg_decks_p${p}`;
    pagePromises.push(
      fetchWithCache({
        memSlot: memCache.decks.get(pk),
        kvKey: pk,
        ttlMs: TTL_DECKS_MS,
        url: `${DOTGG_BASE}/getdecks?game=riftbound&rq=${rq}`,
        validate: (d) => Array.isArray(d)
      }).then((res) => {
        if (Array.isArray(res)) {
          memCache.decks.set(pk, { data: res, fetchedAt: Date.now(), expiresAt: Date.now() + TTL_DECKS_MS });
          return res;
        }
        return [];
      })
    );
  }

  const [popularList, ...pageLists] = await Promise.all([popularPromise, ...pagePromises]);
  const combined = [...popularList, ...pageLists.flat()];
  const seen = new Set();
  const deduped = [];

  for (const deck of combined) {
    if (!deck || typeof deck !== 'object') continue;
    const key = String(deck.fingerprint || deck.slug || deck.name || '').trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    deduped.push({
      ...deck,
      sourceAttribution: 'DotGG (riftbound.gg)'
    });
  }

  return deduped;
}

async function getCardPriceHistory(cardId) {
  const cleanId = String(cardId || '').trim();
  if (!cleanId) return null;
  const key = `riftbound_dotgg_prices_${cleanId.toUpperCase()}`;
  const data = await fetchWithCache({
    memSlot: memCache.cardPrices.get(cleanId.toUpperCase()),
    kvKey: key,
    ttlMs: TTL_PRICES_MS,
    url: `${DOTGG_BASE}/getcardprices?game=riftbound&cardid=${encodeURIComponent(cleanId)}`,
    validate: (d) => d && (Array.isArray(d.lines_cm) || Array.isArray(d.lines))
  });
  if (data) {
    memCache.cardPrices.set(cleanId.toUpperCase(), {
      data,
      fetchedAt: Date.now(),
      expiresAt: Date.now() + TTL_PRICES_MS
    });
  }
  return data;
}

function normalizeRiftboundCollectorNumber(rawNum, setCode = '') {
  const rawInput = String(rawNum || '').trim();
  if (!rawInput) return { raw: '', base: '', printedTotalY: null };

  const slashIdx = rawInput.indexOf('/');
  let basePart = rawInput;
  let printedTotalY = null;
  if (slashIdx > 0) {
    basePart = rawInput.slice(0, slashIdx).trim();
    const totalDigits = rawInput.slice(slashIdx + 1).replace(/\D/g, '');
    if (totalDigits) {
      const parsed = parseInt(totalDigits, 10);
      if (Number.isFinite(parsed) && parsed > 0) printedTotalY = parsed;
    }
  }

  let cleaned = basePart.replace(/[\s#★•]+/g, '').toUpperCase();
  const cleanSet = String(setCode || '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
  if (cleanSet && cleaned.startsWith(`${cleanSet}-`)) {
    cleaned = cleaned.slice(cleanSet.length + 1);
  }
  return {
    raw: basePart,
    base: cleaned,
    printedTotalY
  };
}

function buildRiftboundIdCandidates(setCode, collectorNumber) {
  const cleanSet = String(setCode || '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
  const { base } = normalizeRiftboundCollectorNumber(collectorNumber, cleanSet);
  if (!cleanSet || !base) return [];

  const candidates = [];
  const push = (id) => {
    const u = String(id || '').toUpperCase();
    if (u && !candidates.includes(u)) candidates.push(u);
  };

  // a) Exact ${SET}-${RAW}
  push(`${cleanSet}-${base}`);

  // b) Numeric (or digits + 1 letter suffix): 3-digit zero-pad and strip extra zeros
  const m = /^0*(\d+)([A-Z])?$/i.exec(base);
  if (m) {
    const digitsNoZeros = m[1];
    const suffix = (m[2] || '').toUpperCase();
    const padded3 = digitsNoZeros.padStart(3, '0');
    push(`${cleanSet}-${padded3}${suffix}`);
    push(`${cleanSet}-${digitsNoZeros}${suffix}`);
  }

  return candidates;
}

function deriveRiftboundFinishes(card) {
  if (!card || typeof card !== 'object') return ['Normale'];
  if (isRiftboundHigherRarity(card.rarity)) {
    return ['Foil'];
  }
  const cmPrice = toNum(card.cmPrice);
  const cmFoilPrice = toNum(card.cmFoilPrice);
  const hasNormal = String(card.hasNormal ?? '');
  const hasFoil = String(card.hasFoil ?? '');

  const finishes = [];
  // Do NOT hide 'Normale' just because hasNormal === '0' when cmPrice > 0
  if (cmPrice > 0 || hasNormal === '1' || hasFoil !== '1') {
    finishes.push('Normale');
  }
  if (cmFoilPrice > 0 || hasFoil === '1') {
    finishes.push('Foil');
  }
  return finishes.length > 0 ? finishes : ['Normale'];
}

function deriveRiftboundTreatment(card, collectorNumber = '') {
  const col = String(collectorNumber || '').split('/')[0].trim().toUpperCase();
  const rar = normalizeRiftboundRarity(card?.rarity).toLowerCase();
  if (card?.promo || rar.includes('promo')) {
    return { treatmentLabel: 'Promo', artVariant: 'promo' };
  }
  if (rar === 'signed') {
    return { treatmentLabel: 'Signed', artVariant: 'signed' };
  }
  if (rar === 'overnumbered') {
    return { treatmentLabel: 'Overnumbered', artVariant: 'overnumbered' };
  }
  if (rar === 'showcase') {
    return { treatmentLabel: 'Showcase', artVariant: 'showcase' };
  }
  if (rar === 'alternate art' || /^\d+A$/i.test(col) || /[A-Z]$/.test(col)) {
    return { treatmentLabel: 'Alternate Art', artVariant: 'alternate_art' };
  }
  return { treatmentLabel: 'Normal', artVariant: 'standard' };
}

function riftboundNamesCoherent(ocrNames, card) {
  const normCard = card?.normalizedName || normalizeRiftboundName(card?.nameNormal || card?.name || '');
  if (!normCard) return false;
  const cardTokens = new Set(normCard.split(' ').filter(Boolean));
  for (const rawName of ocrNames) {
    const normOcr = normalizeRiftboundName(rawName);
    if (!normOcr) continue;
    if (normOcr === normCard || normCard.includes(normOcr) || normOcr.includes(normCard)) return true;
    const ocrTokens = normOcr.split(' ').filter(Boolean);
    if (ocrTokens.length === 0) continue;
    let hits = 0;
    for (const t of ocrTokens) {
      if (cardTokens.has(t)) hits++;
    }
    const minLen = Math.min(ocrTokens.length, cardTokens.size);
    if (minLen > 0 && hits / minLen >= 0.5) return true;
  }
  return false;
}

function collectRelatedRiftboundVariants(anchorCard, catalog, preferredSetCode = '') {
  if (!anchorCard || !catalog) return [];
  const anchorId = String(anchorCard.id || '').toUpperCase();
  const anchorSet = String(preferredSetCode || anchorId.split('-')[0] || '').toUpperCase();
  const anchorBaseNum = String(anchorId.split('-').slice(1).join('-') || '').replace(/[A-Z]+$/i, '');
  const normName = anchorCard.normalizedName;

  const seen = new Set([anchorId]);
  const related = [anchorCard];

  // Same normalizedName in same set
  if (normName && catalog.byNormalizedName.has(normName)) {
    for (const c of catalog.byNormalizedName.get(normName)) {
      const cid = String(c.id || '').toUpperCase();
      const cSet = cid.split('-')[0];
      if (!seen.has(cid) && (!anchorSet || cSet === anchorSet)) {
        seen.add(cid);
        related.push(c);
      }
    }
  }

  // Same ${SET}-${NUM} base with different suffixes (alt-art/promo/showcase)
  if (anchorSet && anchorBaseNum) {
    const basePrefix = `${anchorSet}-${anchorBaseNum}`;
    for (const c of catalog.cards || []) {
      const cid = String(c.id || '').toUpperCase();
      if (seen.has(cid)) continue;
      if (cid.startsWith(basePrefix)) {
        const rest = cid.slice(basePrefix.length);
        if (rest === '' || /^[A-Z★]+$/i.test(rest)) {
          seen.add(cid);
          related.push(c);
        }
      }
    }
  }

  return related;
}

function lookupRiftboundCatalog({ setCode = '', collectorNumber = '', name = '', englishName = '', collectorConfidence = 'medium', catalog }) {
  if (!catalog || !catalog.byId) {
    return { cards: [], matchedBy: null, exactCard: null, crossCheckMismatch: false, altArtBaseFallback: false };
  }

  const cleanSet = String(setCode || '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
  const ocrNames = Array.from(new Set([englishName, name].map((s) => String(s || '').trim()).filter(Boolean)));
  let exactCard = null;
  let matchedBy = null;
  let crossCheckMismatch = false;
  let altArtBaseFallback = false;

  // Priority 1 — Code (setCode + collectorNumber)
  if (cleanSet && collectorNumber) {
    const idCandidates = buildRiftboundIdCandidates(cleanSet, collectorNumber);
    for (const cid of idCandidates) {
      if (catalog.byId.has(cid)) {
        const hit = catalog.byId.get(cid);
        const shouldCheckName = ocrNames.length > 0 && collectorConfidence !== 'high';
        if (!shouldCheckName || riftboundNamesCoherent(ocrNames, hit)) {
          exactCard = hit;
          matchedBy = 'code';
        } else {
          crossCheckMismatch = true;
        }
        break;
      }
    }

    // Fallback for Alt-Art suffix (e.g. 020a) when RAD-020a is not yet in DotGG but base RAD-020 exists
    if (!exactCard && !crossCheckMismatch) {
      const normCol = normalizeRiftboundCollectorNumber(collectorNumber, cleanSet);
      const altMatch = /^0*(\d+)a$/i.exec(normCol.base || '');
      if (altMatch) {
        const baseDigits = altMatch[1];
        const baseCandidates = buildRiftboundIdCandidates(cleanSet, baseDigits);
        for (const baseCid of baseCandidates) {
          if (catalog.byId.has(baseCid)) {
            const baseHit = catalog.byId.get(baseCid);
            const shouldCheckName = ocrNames.length > 0 && collectorConfidence !== 'high';
            if (!shouldCheckName || riftboundNamesCoherent(ocrNames, baseHit)) {
              exactCard = baseHit;
              matchedBy = 'code';
              altArtBaseFallback = true;
            }
            break;
          }
        }
      }
    }
  }

  if (exactCard) {
    const cards = collectRelatedRiftboundVariants(exactCard, catalog, cleanSet);
    return { cards, matchedBy, exactCard, crossCheckMismatch, altArtBaseFallback };
  }

  // Priority 2 — Name at center (+ optional setCode)
  if (ocrNames.length > 0) {
    let nameMatches = [];
    for (const qName of ocrNames) {
      const norm = normalizeRiftboundName(qName);
      if (!norm) continue;
      if (catalog.byNormalizedName.has(norm)) {
        nameMatches = [...catalog.byNormalizedName.get(norm)];
        break;
      }
    }

    // Token overlap fallback if 0 exact normalized matches
    if (nameMatches.length === 0) {
      const scored = [];
      for (const qName of ocrNames) {
        const norm = normalizeRiftboundName(qName);
        const qTokens = norm.split(' ').filter(Boolean);
        if (qTokens.length === 0) continue;
        const qSet = new Set(qTokens);
        for (const c of catalog.cards || []) {
          const cNorm = c.normalizedName || '';
          if (!cNorm) continue;
          const cTokens = cNorm.split(' ').filter(Boolean);
          if (cTokens.length === 0) continue;
          let hits = 0;
          for (const t of qSet) {
            if (cTokens.includes(t)) hits++;
          }
          if (hits === 0) continue;
          const union = new Set([...qTokens, ...cTokens]).size;
          const jaccard = hits / union;
          const contain = hits / Math.min(qSet.size, cTokens.length);
          const score = Math.max(jaccard, contain * 0.85);
          if (score >= 0.55) {
            scored.push({ card: c, score });
          }
        }
        if (scored.length > 0) break;
      }
      scored.sort((a, b) => b.score - a.score);
      nameMatches = scored.slice(0, 12).map((s) => s.card);
    }

    if (nameMatches.length > 0) {
      matchedBy = 'name';
      if (cleanSet && !crossCheckMismatch) {
        const inSet = nameMatches.filter((c) => String(c.id || '').toUpperCase().startsWith(`${cleanSet}-`));
        const outSet = nameMatches.filter((c) => !String(c.id || '').toUpperCase().startsWith(`${cleanSet}-`));
        nameMatches = [...inSet, ...outSet];
      }
      // Also pull related variants in the primary card's set
      const related = collectRelatedRiftboundVariants(nameMatches[0], catalog, cleanSet || '');
      const seen = new Set(related.map((c) => c.id.toUpperCase()));
      for (const c of nameMatches) {
        if (!seen.has(c.id.toUpperCase())) {
          seen.add(c.id.toUpperCase());
          related.push(c);
        }
      }
      return { cards: related.slice(0, 12), matchedBy, exactCard: null, crossCheckMismatch };
    }
  }

  return { cards: [], matchedBy: null, exactCard: null, crossCheckMismatch };
}

module.exports = {
  RIFTBOUND_RARITIES,
  normalizeRiftboundRarity,
  isRiftboundHigherRarity,
  normalizeRiftboundName,
  normalizeRiftboundCard,
  normalizeRiftboundCollectorNumber,
  deriveRiftboundFinishes,
  deriveRiftboundTreatment,
  lookupRiftboundCatalog,
  extractRiftboundPriceByFinish,
  getSets,
  getCatalog,
  findCardByInventoryItem,
  getMetaDecks,
  getCardPriceHistory
};
