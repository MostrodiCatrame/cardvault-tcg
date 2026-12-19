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
    rarity: String(raw.rarity || '').trim(),
    imageUrl: String(raw.image || '').trim(),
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
  const cmPrice = toNum(card.cmPrice);
  const cmFoilPrice = toNum(card.cmFoilPrice);
  const usdPrice = toNum(card.usdPrice ?? card.price);
  const usdFoilPrice = toNum(card.usdFoilPrice ?? card.foilPrice);
  const usdToEur = (v) => (v > 0 ? Number((v * 0.92).toFixed(2)) : 0);

  if (target === 'foil') {
    if (cmFoilPrice > 0) {
      const p = Number(cmFoilPrice.toFixed(2));
      return { unitPrice: p, eurPrice: p, isEstimate: false, sourceFinish: 'foil' };
    }
    const estFoil = usdToEur(usdFoilPrice);
    if (estFoil > 0) {
      return { unitPrice: estFoil, eurPrice: estFoil, isEstimate: true, sourceFinish: 'foil' };
    }
    return { unitPrice: 0, eurPrice: 0, isEstimate: false, sourceFinish: null };
  }

  // Normale / nonfoil
  if (cmPrice > 0) {
    const p = Number(cmPrice.toFixed(2));
    return { unitPrice: p, eurPrice: p, isEstimate: false, sourceFinish: 'nonfoil' };
  }
  if (cmFoilPrice > 0) {
    const p = Number(cmFoilPrice.toFixed(2));
    return { unitPrice: p, eurPrice: p, isEstimate: false, sourceFinish: 'foil' };
  }
  const estUsd = usdToEur(usdPrice);
  if (estUsd > 0) {
    return { unitPrice: estUsd, eurPrice: estUsd, isEstimate: true, sourceFinish: 'nonfoil' };
  }
  const estUsdFoil = usdToEur(usdFoilPrice);
  if (estUsdFoil > 0) {
    return { unitPrice: estUsdFoil, eurPrice: estUsdFoil, isEstimate: true, sourceFinish: 'foil' };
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
  const byNormalizedName = new Map();
  const legends = [];

  for (const raw of rawCards) {
    const card = normalizeRiftboundCard(raw);
    if (!card || !card.id) continue;
    cards.push(card);
    byId.set(card.id.toUpperCase(), card);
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

  const value = { sets, cards, byId, byNormalizedName, legends };
  if (cards.length > 0) {
    memCache.catalog = { value, expiresAt: now + TTL_CATALOG_MS };
  }
  return value;
}

/**
 * Matches a local inventory item to a DotGG card.
 * Handles external ID mismatches (e.g. SFD-361724 -> SFD-029) by matching
 * normalizedName first and exact id/code as fallback (and honoring externalIds.dotggId).
 */
function findCardByInventoryItem(item, catalog) {
  if (!item || !catalog) return null;
  const dotggId = String(item.externalIds?.dotggId || '').trim().toUpperCase();
  if (dotggId && catalog.byId.has(dotggId)) {
    return catalog.byId.get(dotggId);
  }

  const candidateNames = [item.englishName, item.canonicalName, item.name].filter(Boolean);
  for (const nm of candidateNames) {
    const norm = normalizeRiftboundName(nm);
    if (norm && catalog.byNormalizedName.has(norm)) {
      const list = catalog.byNormalizedName.get(norm);
      if (list.length === 1) return list[0];
      // Prefer matching code if multiple printings exist
      const itemCode = String(item.code || item.printedCode || '').trim().toUpperCase();
      if (itemCode) {
        const exact = list.find((c) => c.id.toUpperCase() === itemCode);
        if (exact) return exact;
      }
      return list[0];
    }
  }

  const itemCode = String(item.code || item.printedCode || item.id || '').trim().toUpperCase();
  if (itemCode && catalog.byId.has(itemCode)) {
    return catalog.byId.get(itemCode);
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

module.exports = {
  normalizeRiftboundName,
  normalizeRiftboundCard,
  extractRiftboundPriceByFinish,
  getSets,
  getCatalog,
  findCardByInventoryItem,
  getMetaDecks,
  getCardPriceHistory
};
