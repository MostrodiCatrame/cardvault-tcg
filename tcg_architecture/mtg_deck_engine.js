/**
 * MTG Commander Meta & Deck Engine (EDHREC JSON + Scryfall EUR pricing).
 * Pure JS, zero npm dependencies.
 */

const https = require('https');
const dbClient = require('../db/client');
const {
  fetchScryfallJson,
  fetchScryfallCollection,
  extractScryfallPriceByFinish,
  extractScryfallImages
} = require('./mtg_scryfall_service');

const EDHREC_TIMEOUT_MS = 10000;
const EDHREC_TTL_MS = 24 * 60 * 60 * 1000; // 24h
const EDHREC_HEADERS = {
  'User-Agent': 'CardVaultTCG/1.0',
  Accept: 'application/json'
};

const edhrecMemCache = new Map(); // slug -> { data, expiresAt, fetchedAt }

function normalizeMtgName(name) {
  return String(name || '')
    .split('//')[0]
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function toEdhrecSlug(name) {
  return String(name || '')
    .split('//')[0]
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/['’`.,:!?()"]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function fetchEdhrecJson(url) {
  return new Promise((resolve) => {
    try {
      const req = https.get(url, { headers: EDHREC_HEADERS }, (res) => {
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
      req.setTimeout(EDHREC_TIMEOUT_MS, () => {
        req.destroy();
        resolve(null);
      });
      req.on('error', () => resolve(null));
    } catch (_) {
      resolve(null);
    }
  });
}

async function getEdhrecCommanderData(commanderNameOrSlug) {
  const slug = toEdhrecSlug(commanderNameOrSlug);
  if (!slug) return null;

  const now = Date.now();
  const mem = edhrecMemCache.get(slug);
  if (mem && mem.data && mem.expiresAt > now) {
    return mem.data;
  }

  const kvKey = `mtg_edhrec_cmd_${slug}`;
  let kvEntry = null;
  try {
    kvEntry = await dbClient.getKv(kvKey);
    if (kvEntry && kvEntry.data && Number(kvEntry.expiresAt) > now) {
      edhrecMemCache.set(slug, kvEntry);
      return kvEntry.data;
    }
  } catch (_) {}

  const url = `https://json.edhrec.com/pages/commanders/${encodeURIComponent(slug)}.json`;
  const fresh = await fetchEdhrecJson(url);
  if (fresh && fresh.container?.json_dict) {
    const entry = { data: fresh, fetchedAt: now, expiresAt: now + EDHREC_TTL_MS };
    edhrecMemCache.set(slug, entry);
    try {
      await dbClient.setKv(kvKey, entry);
    } catch (_) {}
    return fresh;
  }

  if (mem && mem.data) return mem.data;
  if (kvEntry && kvEntry.data) return kvEntry.data;
  return null;
}

const PREFERRED_CARDLIST_TAGS = [
  'High Lift Cards',
  'Top Cards',
  'Creatures',
  'Instants',
  'Sorceries',
  'Utility Artifacts',
  'Mana Artifacts',
  'Enchantments',
  'Planeswalkers',
  'Utility Lands',
  'Lands',
  'New Cards'
];

function extractEdhrecRecommendedCards(edhrecData, maxCards = 99) {
  const cardlists = Array.isArray(edhrecData?.container?.json_dict?.cardlists)
    ? edhrecData.container.json_dict.cardlists
    : [];

  const byHeader = new Map();
  for (const cl of cardlists) {
    const header = String(cl?.header || cl?.tag || '').trim();
    if (header) byHeader.set(header.toLowerCase(), cl);
  }

  const seen = new Set();
  const collected = [];

  const pushViews = (listHeader, views) => {
    for (const cv of views || []) {
      const name = String(cv?.name || '').trim();
      const norm = normalizeMtgName(name);
      if (!name || !norm || seen.has(norm)) continue;
      seen.add(norm);
      collected.push({
        name,
        normalizedName: norm,
        sanitized: cv.sanitized || '',
        slug: cv.slug || '',
        category: listHeader,
        synergy: Number(cv.synergy ?? 0),
        lift: Number(cv.lift ?? 0),
        numDecks: Number(cv.num_decks ?? 0),
        potentialDecks: Number(cv.potential_decks ?? 0),
        trendZscore: Number(cv.trend_zscore ?? 0)
      });
      if (collected.length >= maxCards) return true;
    }
    return false;
  };

  for (const header of PREFERRED_CARDLIST_TAGS) {
    const cl = byHeader.get(header.toLowerCase());
    if (cl && Array.isArray(cl.cardviews)) {
      if (pushViews(header, cl.cardviews)) break;
    }
  }

  if (collected.length < maxCards) {
    for (const cl of cardlists) {
      if (pushViews(String(cl?.header || 'Other'), cl?.cardviews || [])) break;
    }
  }

  return collected;
}

async function fetchScryfallCommanderFallback(commanderName, maxCards = 60) {
  const commander = await fetchScryfallJson(
    `https://api.scryfall.com/cards/named?fuzzy=${encodeURIComponent(commanderName)}`
  );
  if (!commander) {
    return { commander: null, cards: [], tagCounts: [], source: 'scryfall_fallback' };
  }
  const colorIdentity = Array.isArray(commander.color_identity) ? commander.color_identity : [];
  const ciStr = colorIdentity.length > 0 ? colorIdentity.join('').toLowerCase() : 'c';
  const searchUrl = `https://api.scryfall.com/cards/search?q=${encodeURIComponent(
    `id<=${ciStr} f:commander -is:commander`
  )}&order=edhrec`;
  const searchRes = await fetchScryfallJson(searchUrl);
  const scryCards = Array.isArray(searchRes?.data) ? searchRes.data.slice(0, maxCards) : [];

  const cards = scryCards.map((sc) => ({
    name: sc.name,
    normalizedName: normalizeMtgName(sc.name),
    category: sc.type_line || 'Scryfall EDHREC Rank',
    synergy: 0,
    lift: 0,
    numDecks: 0,
    potentialDecks: 0,
    scryCard: sc
  }));

  return { commander, cards, tagCounts: [], source: 'scryfall_fallback' };
}

function buildMtgInventoryMap(inventoryItems) {
  const byName = new Map();
  for (const item of inventoryItems || []) {
    const qty = Number(item.quantity) || 0;
    if (qty <= 0) continue;
    const names = [item.englishName, item.canonicalName, item.name].filter(Boolean);
    const itemAssigns = Array.isArray(item.deckAssignments) ? item.deckAssignments : [];
    for (const nm of names) {
      const norm = normalizeMtgName(nm);
      if (norm) {
        if (!byName.has(norm)) {
          byName.set(norm, { qty: 0, item, assignments: [] });
        }
        const entry = byName.get(norm);
        entry.qty += qty;
        for (const a of itemAssigns) {
          const dName = String(a?.deckName || '').trim();
          const aQty = Math.floor(Number(a?.qty) || 0);
          if (!dName || aQty < 1) continue;
          const ex = entry.assignments.find((x) => x.deckName.toLowerCase() === dName.toLowerCase());
          if (ex) ex.qty += aQty;
          else entry.assignments.push({ deckName: dName, qty: aQty });
        }
      }
    }
  }
  return byName;
}

/**
 * Analyzes a Commander against EDHREC (with silent Scryfall fallback) and user's MTG inventory.
 */
async function analyzeMtgCommander({ commanderName, inventoryItems = [], includeScryfallPrices = true }) {
  const cleanName = String(commanderName || '').trim();
  if (!cleanName) {
    throw new Error('Nome commander mancante');
  }

  const edhrecData = await getEdhrecCommanderData(cleanName);
  let source = 'edhrec';
  let recCards = [];
  let tagCounts = [];
  let commanderScry = null;

  if (edhrecData) {
    recCards = extractEdhrecRecommendedCards(edhrecData, 99);
    tagCounts = Array.isArray(edhrecData.tag_counts)
      ? edhrecData.tag_counts
      : Array.isArray(edhrecData.container?.json_dict?.tag_counts)
        ? edhrecData.container.json_dict.tag_counts
        : [];
  }

  if (!edhrecData || recCards.length === 0) {
    const fb = await fetchScryfallCommanderFallback(cleanName, 60);
    source = fb.source;
    commanderScry = fb.commander;
    recCards = fb.cards;
    tagCounts = fb.tagCounts;
  }

  const invMap = buildMtgInventoryMap(inventoryItems);
  const ownedCards = [];
  const missingRaw = [];

  // Check commander ownership too
  const cmdNorm = normalizeMtgName(commanderScry?.name || cleanName);
  const cmdOwnedQty = invMap.get(cmdNorm)?.qty || 0;

  const currentDeckLower = String(commanderScry?.name || cleanName).trim().toLowerCase();
  for (const rc of recCards) {
    const invEntry = invMap.get(rc.normalizedName);
    const physicalQty = invEntry ? invEntry.qty : 0;
    const ownedQty = invEntry ? Math.min(1, physicalQty) : 0;
    const assignedDecks = (invEntry?.assignments || [])
      .filter((a) => !currentDeckLower || a.deckName.toLowerCase() !== currentDeckLower)
      .map((a) => ({ deckName: a.deckName, qty: a.qty }));
    const assignedQty = assignedDecks.reduce((s, a) => s + a.qty, 0);
    const freeQty = Math.max(0, physicalQty - assignedQty);
    const availabilityStatus = ownedQty < 1
      ? 'missing'
      : freeQty >= 1
        ? 'free'
        : 'in_other_decks';

    if (ownedQty > 0) {
      ownedCards.push({
        name: rc.name,
        ownedQty: 1,
        freeQty,
        assignedQty,
        assignedDecks,
        availabilityStatus,
        requiredQty: 1,
        category: rc.category,
        synergy: rc.synergy,
        lift: rc.lift,
        imageUrl: invEntry.item?.imageUrl || ''
      });
    } else {
      missingRaw.push(rc);
    }
  }

  // Resolve Scryfall EUR prices for missing cards
  const scryByNorm = new Map();
  if (includeScryfallPrices && missingRaw.length > 0) {
    const prefilled = [];
    const toFetch = [];
    for (const m of missingRaw) {
      if (m.scryCard) {
        prefilled.push(m.scryCard);
      } else {
        toFetch.push({ name: m.name });
      }
    }
    for (const sc of prefilled) {
      scryByNorm.set(normalizeMtgName(sc.name), sc);
    }
    if (toFetch.length > 0) {
      const coll = await fetchScryfallCollection(toFetch.slice(0, 75));
      for (const sc of coll.data || []) {
        scryByNorm.set(normalizeMtgName(sc.name), sc);
      }
    }
  }

  let missingCostEur = 0;
  const missingCards = missingRaw.map((m) => {
    const sc = scryByNorm.get(m.normalizedName);
    const priceInfo = sc ? extractScryfallPriceByFinish(sc, 'nonfoil') : { unitPrice: 0 };
    const images = sc ? extractScryfallImages(sc) : { imageUrl: '' };
    const unitPriceEur = Number(priceInfo.unitPrice || 0);
    missingCostEur += unitPriceEur;
    return {
      name: m.name,
      missingQty: 1,
      ownedQty: 0,
      freeQty: 0,
      assignedQty: 0,
      assignedDecks: [],
      availabilityStatus: 'missing',
      requiredQty: 1,
      category: m.category,
      synergy: m.synergy,
      lift: m.lift,
      unitPriceEur,
      lineCostEur: unitPriceEur,
      imageUrl: images.imageUrl || ''
    };
  });

  const requiredCount = recCards.length;
  const ownedCount = ownedCards.length;
  const completionPct = requiredCount > 0 ? Math.round((ownedCount / requiredCount) * 100) : 0;

  return {
    commander: commanderScry?.name || cleanName,
    commanderSlug: toEdhrecSlug(commanderScry?.name || cleanName),
    commanderOwned: cmdOwnedQty > 0,
    source,
    ownedCount,
    requiredCount,
    completionPct,
    ownedCards,
    missingCards,
    missingCostEur: Number(missingCostEur.toFixed(2)),
    tag_counts: tagCounts
  };
}

function isLegendaryCandidate(item) {
  const typeStr = String(item?.cardType || item?.mechanics?.typeLine || '').toLowerCase();
  if (!typeStr) return false;
  return typeStr.includes('legendary') && (typeStr.includes('creature') || typeStr.includes('planeswalker'));
}

/**
 * Ranks legendary creatures/planeswalkers in the user's MTG inventory by EDHREC/Scryfall buildability.
 */
async function rankBuildableCommandersFromInventory(inventoryItems = [], { limit = 15 } = {}) {
  const seen = new Set();
  const candidates = [];

  for (const item of inventoryItems) {
    if (!isLegendaryCandidate(item)) continue;
    const name = String(item.englishName || item.canonicalName || item.name || '').trim();
    const norm = normalizeMtgName(name);
    if (!name || !norm || seen.has(norm)) continue;
    seen.add(norm);
    candidates.push({ name, imageUrl: item.imageUrl || '' });
  }

  const sliced = candidates.slice(0, Math.min(20, Math.max(1, Number(limit) || 15)));
  const results = [];

  for (const cand of sliced) {
    try {
      const analysis = await analyzeMtgCommander({
        commanderName: cand.name,
        inventoryItems,
        includeScryfallPrices: false
      });
      results.push({
        commander: analysis.commander,
        commanderSlug: analysis.commanderSlug,
        imageUrl: cand.imageUrl,
        source: analysis.source,
        completionPct: analysis.completionPct,
        ownedCount: analysis.ownedCount,
        requiredCount: analysis.requiredCount,
        missingCostEur: analysis.missingCostEur,
        tag_counts: (analysis.tag_counts || []).slice(0, 8)
      });
    } catch (_) {}
  }

  results.sort((a, b) => b.completionPct - a.completionPct || b.ownedCount - a.ownedCount);
  return results;
}

/**
 * Parses MTG decklist text ("4 Lightning Bolt" / "1x Sol Ring") and matches against Scryfall + inventory.
 */
async function importMtgDeckText(rawText, inventoryItems = []) {
  const lines = String(rawText || '').split(/\r?\n/);
  const parsedEntries = [];
  let currentZone = 'mainboard';

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('//') || line.startsWith('#')) continue;
    const lower = line.replace(/[:\[\]]/g, '').toLowerCase();
    if (lower === 'sideboard' || lower === 'side') {
      currentZone = 'sideboard';
      continue;
    }
    if (lower === 'commander' || lower === 'commanders') {
      currentZone = 'commander';
      continue;
    }
    if (lower === 'deck' || lower === 'mainboard' || lower === 'main') {
      currentZone = 'mainboard';
      continue;
    }

    const m = line.match(/^(\d+)\s*[xX]?\s+(.+?)(?:\s+\([A-Z0-9]+\)\s*\d*)?$/);
    const qty = m ? Math.max(1, parseInt(m[1], 10) || 1) : 1;
    const name = (m ? m[2] : line).trim();
    if (name) {
      parsedEntries.push({ name, normalizedName: normalizeMtgName(name), qty, zone: currentZone });
    }
  }

  const coll = await fetchScryfallCollection(parsedEntries.map((e) => ({ name: e.name })));
  const scryByNorm = new Map();
  for (const sc of coll.data || []) {
    scryByNorm.set(normalizeMtgName(sc.name), sc);
  }

  const invMap = buildMtgInventoryMap(inventoryItems);
  const ownedCards = [];
  const missingCards = [];
  let ownedCount = 0;
  let requiredCount = 0;
  let missingCostEur = 0;

  const cards = parsedEntries.map((e) => {
    const sc = scryByNorm.get(e.normalizedName);
    const priceInfo = sc ? extractScryfallPriceByFinish(sc, 'nonfoil') : { unitPrice: 0 };
    const images = sc ? extractScryfallImages(sc) : { imageUrl: '' };
    const unitPriceEur = Number(priceInfo.unitPrice || 0);

    const invEntry = invMap.get(e.normalizedName);
    const avail = invEntry ? invEntry.qty : 0;
    const ownedQty = Math.min(e.qty, avail);
    const missingQty = e.qty - ownedQty;

    requiredCount += e.qty;
    ownedCount += ownedQty;

    if (ownedQty > 0) {
      ownedCards.push({
        name: sc?.name || e.name,
        ownedQty,
        requiredQty: e.qty,
        zone: e.zone,
        imageUrl: images.imageUrl || invEntry?.item?.imageUrl || ''
      });
    }
    if (missingQty > 0) {
      const lineCost = Number((missingQty * unitPriceEur).toFixed(2));
      missingCostEur += lineCost;
      missingCards.push({
        name: sc?.name || e.name,
        missingQty,
        requiredQty: e.qty,
        zone: e.zone,
        unitPriceEur,
        lineCostEur: lineCost,
        imageUrl: images.imageUrl || ''
      });
    }

    return {
      name: sc?.name || e.name,
      qty: e.qty,
      zone: e.zone,
      foundOnScryfall: Boolean(sc),
      unitPriceEur,
      imageUrl: images.imageUrl || '',
      typeLine: sc?.type_line || '',
      manaCost: sc?.mana_cost || ''
    };
  });

  const completionPct = requiredCount > 0 ? Math.round((ownedCount / requiredCount) * 100) : 0;

  return {
    cards,
    ownedCount,
    requiredCount,
    completionPct,
    ownedCards,
    missingCards,
    missingCostEur: Number(missingCostEur.toFixed(2))
  };
}

module.exports = {
  normalizeMtgName,
  toEdhrecSlug,
  getEdhrecCommanderData,
  analyzeMtgCommander,
  rankBuildableCommandersFromInventory,
  importMtgDeckText
};
