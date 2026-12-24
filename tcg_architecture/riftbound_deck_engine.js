/**
 * Riftbound Deck Engine: partitioning, official rules validation,
 * inventory matching, deterministic card suggestions, and text import.
 */

const {
  normalizeRiftboundName,
  extractRiftboundPriceByFinish
} = require('./riftbound_dotgg_service');

function resolveCardFromCatalog(cardIdOrName, catalog) {
  if (!catalog || !cardIdOrName) return null;
  const raw = String(cardIdOrName).trim();
  if (!raw) return null;
  const upper = raw.toUpperCase();
  if (catalog.byId && catalog.byId.has(upper)) {
    return catalog.byId.get(upper);
  }
  const norm = normalizeRiftboundName(raw);
  if (norm && catalog.byNormalizedName && catalog.byNormalizedName.has(norm)) {
    return catalog.byNormalizedName.get(norm)[0];
  }
  return null;
}

function isType(card, target) {
  if (!card || !Array.isArray(card.type)) return false;
  const tLower = target.toLowerCase();
  return card.type.some((t) => String(t || '').toLowerCase() === tLower);
}

function isSignatureCard(card) {
  if (!card) return false;
  return (
    String(card.supertype || '').toLowerCase() === 'signature' ||
    isType(card, 'signature')
  );
}

function isChampionCard(card) {
  if (!card) return false;
  return (
    String(card.supertype || '').toLowerCase() === 'champion' ||
    isType(card, 'champion')
  );
}

function isDomainAllowed(cardDomains, legendDomains) {
  if (!Array.isArray(legendDomains) || legendDomains.length === 0) return true;
  if (!Array.isArray(cardDomains) || cardDomains.length === 0) return true;
  const allowed = new Set(legendDomains.map((d) => String(d).toLowerCase()));
  return cardDomains.every((d) => {
    const dl = String(d || '').toLowerCase();
    return !dl || dl === 'colorless' || dl === 'neutral' || allowed.has(dl);
  });
}

function isChampionCompatibleWithLegend(championCard, legendCard) {
  if (!championCard || !legendCard) return true;
  if (!isDomainAllowed(championCard.domains, legendCard.domains)) return false;
  const legendTags = new Set((legendCard.tags || []).map((t) => String(t).toLowerCase()));
  const champTags = (championCard.tags || []).map((t) => String(t).toLowerCase());
  if (legendTags.size > 0 && champTags.length > 0) {
    return champTags.some((t) => legendTags.has(t));
  }
  return true;
}

function toSlotEntry(card, qty, fallbackId = '') {
  const priceInfo = card ? extractRiftboundPriceByFinish(card, 'nonfoil') : { unitPrice: 0 };
  return {
    cardId: card ? card.id : String(fallbackId || ''),
    name: card ? card.name : String(fallbackId || 'Unknown Card'),
    normalizedName: card ? card.normalizedName : normalizeRiftboundName(fallbackId),
    qty: Number(qty) || 1,
    type: card ? card.type : [],
    supertype: card ? card.supertype : '',
    domains: card ? card.domains : [],
    cost: card ? card.cost : null,
    power: card ? card.power : null,
    might: card ? card.might : null,
    tags: card ? card.tags : [],
    keywords: card ? card.keywords : [],
    runeCostTokens: card ? card.runeCostTokens : [],
    imageUrl: card ? card.imageUrl : '',
    banned: card ? Boolean(card.banned) : false,
    unitPriceEur: Number(priceInfo.unitPrice || 0),
    card
  };
}

/**
 * Partitions a DotGG deck object into official Riftbound zones:
 * legend (1), chosenChampion (1), mainboard (target 40), runes (target 12),
 * battlefields (target 3), sideboard (max 10).
 */
function partitionDotggDeck(metaDeck, catalog) {
  const legend = [];
  const chosenChampion = [];
  const mainboard = [];
  const runes = [];
  const battlefields = [];
  const sideboard = [];

  const leaderId = String(metaDeck?.leader || '').trim();
  const leaderCard = leaderId ? resolveCardFromCatalog(leaderId, catalog) : null;
  if (leaderCard) {
    legend.push(toSlotEntry(leaderCard, 1, leaderId));
  }

  const rawDeckMap = metaDeck?.deck && typeof metaDeck.deck === 'object' ? metaDeck.deck : {};
  const rawSideMap =
    (metaDeck?.side && typeof metaDeck.side === 'object' ? metaDeck.side : null) ||
    (metaDeck?.sideboard && typeof metaDeck.sideboard === 'object' ? metaDeck.sideboard : null) ||
    {};

  let mainCount = 0;
  const MAIN_CAP = 40;

  for (const [cardId, rawQty] of Object.entries(rawDeckMap)) {
    const qty = Math.max(1, parseInt(rawQty, 10) || 1);
    const card = resolveCardFromCatalog(cardId, catalog);
    if (!card) {
      mainboard.push(toSlotEntry(null, qty, cardId));
      mainCount += qty;
      continue;
    }

    if (isType(card, 'Legend')) {
      if (legend.length === 0) {
        legend.push(toSlotEntry(card, 1, cardId));
      } else if (legend[0].cardId.toUpperCase() !== card.id.toUpperCase()) {
        legend.push(toSlotEntry(card, qty, cardId));
      }
      continue;
    }

    if (isType(card, 'Rune')) {
      runes.push(toSlotEntry(card, qty, cardId));
      continue;
    }

    if (isType(card, 'Battlefield')) {
      battlefields.push(toSlotEntry(card, qty, cardId));
      continue;
    }

    let remainingQty = qty;
    if (
      chosenChampion.length === 0 &&
      isChampionCard(card) &&
      isChampionCompatibleWithLegend(card, legend[0]?.card || leaderCard)
    ) {
      chosenChampion.push(toSlotEntry(card, 1, cardId));
      remainingQty -= 1;
    }

    if (remainingQty > 0) {
      if (mainCount + remainingQty <= MAIN_CAP) {
        mainboard.push(toSlotEntry(card, remainingQty, cardId));
        mainCount += remainingQty;
      } else {
        const fitMain = Math.max(0, MAIN_CAP - mainCount);
        if (fitMain > 0) {
          mainboard.push(toSlotEntry(card, fitMain, cardId));
          mainCount += fitMain;
        }
        const overflow = remainingQty - fitMain;
        if (overflow > 0) {
          sideboard.push(toSlotEntry(card, overflow, cardId));
        }
      }
    }
  }

  for (const [cardId, rawQty] of Object.entries(rawSideMap)) {
    const qty = Math.max(1, parseInt(rawQty, 10) || 1);
    const card = resolveCardFromCatalog(cardId, catalog);
    sideboard.push(toSlotEntry(card, qty, cardId));
  }

  return {
    legend,
    chosenChampion,
    mainboard,
    runes,
    battlefields,
    sideboard
  };
}

function sumQty(list) {
  return (list || []).reduce((acc, item) => acc + (Number(item.qty) || 0), 0);
}

/**
 * Computes recommended 12-rune split proportional to :rb_rune_<domain>: tokens and power requirements in Main Deck.
 */
function computeRecommendedRuneRatio(legendDomains, mainboard, chosenChampion) {
  const domains = Array.isArray(legendDomains) ? legendDomains.filter(Boolean) : [];
  if (domains.length === 0) return {};

  const weights = new Map();
  for (const d of domains) weights.set(d.toLowerCase(), 0);

  const cards = [...(chosenChampion || []), ...(mainboard || [])];
  for (const entry of cards) {
    const qty = Number(entry.qty) || 1;
    const tokens = entry.runeCostTokens || entry.card?.runeCostTokens || [];
    const powerWeight = Number(entry.power ?? entry.card?.power ?? 0) > 0 ? Number(entry.power ?? entry.card?.power) : 1;
    if (tokens.length > 0) {
      for (const tok of tokens) {
        if (weights.has(tok.toLowerCase())) {
          weights.set(tok.toLowerCase(), weights.get(tok.toLowerCase()) + qty * powerWeight);
        }
      }
    } else {
      const cardDomains = entry.domains || entry.card?.domains || [];
      for (const cd of cardDomains) {
        const dl = String(cd).toLowerCase();
        if (weights.has(dl)) {
          weights.set(dl, weights.get(dl) + qty * powerWeight);
        }
      }
    }
  }

  const totalWeight = Array.from(weights.values()).reduce((a, b) => a + b, 0);
  const ratio = {};
  if (totalWeight <= 0) {
    const even = Math.floor(12 / domains.length);
    let rem = 12 - even * domains.length;
    for (const d of domains) {
      ratio[d] = even + (rem > 0 ? 1 : 0);
      if (rem > 0) rem--;
    }
    return ratio;
  }

  let assigned = 0;
  const entries = domains.map((d) => {
    const exact = (weights.get(d.toLowerCase()) / totalWeight) * 12;
    const floored = Math.floor(exact);
    assigned += floored;
    return { domain: d, floored, frac: exact - floored };
  });

  entries.sort((a, b) => b.frac - a.frac);
  let leftover = 12 - assigned;
  for (const e of entries) {
    const extra = leftover > 0 ? 1 : 0;
    if (leftover > 0) leftover--;
    ratio[e.domain] = e.floored + extra;
  }
  return ratio;
}

/**
 * Validates a partitioned Riftbound deck against official rules.
 */
function validateRiftboundDeck(partitioned) {
  const errors = [];
  const warnings = [];
  const bannedCards = [];

  const legendCount = sumQty(partitioned.legend);
  const championCount = sumQty(partitioned.chosenChampion);
  const mainCount = sumQty(partitioned.mainboard);
  const runeCount = sumQty(partitioned.runes);
  const battlefieldCount = sumQty(partitioned.battlefields);
  const sideCount = sumQty(partitioned.sideboard);

  if (legendCount !== 1) {
    errors.push(`Legend deve essere esattamente 1 (trovate: ${legendCount}).`);
  }
  if (championCount !== 1) {
    errors.push(`Chosen Champion deve essere esattamente 1 (trovati: ${championCount}).`);
  }
  if (mainCount !== 40) {
    errors.push(`Main Deck deve contenere 40 carte (attuali: ${mainCount}).`);
  }
  if (runeCount !== 12) {
    errors.push(`Rune Deck deve contenere 12 carte (attuali: ${runeCount}).`);
  }
  if (battlefieldCount !== 3) {
    errors.push(`Battlefields devono essere esattamente 3 (attuali: ${battlefieldCount}).`);
  }
  if (sideCount > 10) {
    errors.push(`Sideboard non può superare 10 carte (attuali: ${sideCount}).`);
  }

  const legendCard = partitioned.legend?.[0]?.card || null;
  const legendDomains = legendCard?.domains || [];

  if (legendCard && partitioned.chosenChampion?.[0]?.card) {
    const champ = partitioned.chosenChampion[0].card;
    if (!isChampionCompatibleWithLegend(champ, legendCard)) {
      errors.push(`Chosen Champion "${champ.name}" non è compatibile con i domini/tag della Legend "${legendCard.name}".`);
    }
  }

  // Copy limit: max 3 per full name across mainboard + chosenChampion + sideboard, max 3 Signature total
  const copiesByName = new Map();
  let signatureTotal = 0;

  const checkZoneCards = (zoneName, list, checkDomains = true, checkCopyLimit = true) => {
    for (const entry of list || []) {
      const card = entry.card;
      const qty = Number(entry.qty) || 0;
      if (entry.banned || card?.banned) {
        bannedCards.push({ cardId: entry.cardId, name: entry.name, zone: zoneName });
        errors.push(`Carta bandita presente in ${zoneName}: ${entry.name}.`);
      }
      if (checkDomains && legendDomains.length > 0 && card && !isDomainAllowed(card.domains, legendDomains)) {
        errors.push(`Carta "${entry.name}" (${(card.domains || []).join('/')}) fuori dai domini della Legend (${legendDomains.join('/')}).`);
      }
      if (checkCopyLimit) {
        const key = entry.normalizedName || normalizeRiftboundName(entry.name);
        if (key) {
          copiesByName.set(key, (copiesByName.get(key) || 0) + qty);
        }
        if (isSignatureCard(card)) {
          signatureTotal += qty;
        }
      }
    }
  };

  checkZoneCards('Legend', partitioned.legend, false, false);
  checkZoneCards('Chosen Champion', partitioned.chosenChampion, true, true);
  checkZoneCards('Main Deck', partitioned.mainboard, true, true);
  checkZoneCards('Rune Deck', partitioned.runes, true, false);
  checkZoneCards('Battlefields', partitioned.battlefields, false, false);
  checkZoneCards('Sideboard', partitioned.sideboard, true, true);

  for (const [normName, total] of copiesByName.entries()) {
    if (total > 3) {
      errors.push(`Limite copie superato (max 3): "${normName}" ha ${total} copie.`);
    }
  }
  if (signatureTotal > 3) {
    errors.push(`Massimo 3 carte Signature totali ammesse nel mazzo (attuali: ${signatureTotal}).`);
  }

  const recommendedRuneRatio = computeRecommendedRuneRatio(
    legendDomains,
    partitioned.mainboard,
    partitioned.chosenChampion
  );

  if (mainCount < 40 && mainCount > 0) {
    warnings.push(`Mancano ${40 - mainCount} carte per completare il Main Deck.`);
  }

  return {
    isValid: errors.length === 0,
    errors,
    warnings,
    bannedCards,
    counts: {
      legend: legendCount,
      chosenChampion: championCount,
      mainboard: mainCount,
      runes: runeCount,
      battlefields: battlefieldCount,
      sideboard: sideCount
    },
    legendDomains,
    recommendedRuneRatio
  };
}

function buildInventoryLookup(inventoryItems) {
  const byName = new Map();
  const byId = new Map();
  const assignmentsByName = new Map();
  const assignmentsById = new Map();

  const mergeAssignments = (map, key, rawAssignments, maxQty) => {
    if (!key || !Array.isArray(rawAssignments) || rawAssignments.length === 0) return;
    const list = map.get(key) || [];
    let remaining = Number.isFinite(maxQty) ? maxQty : Infinity;
    for (const a of rawAssignments) {
      const deckName = String(a?.deckName || '').trim();
      const q = Math.min(remaining, Math.floor(Number(a?.qty) || 0));
      if (!deckName || q < 1) continue;
      remaining -= q;
      const existing = list.find((x) => x.deckName.toLowerCase() === deckName.toLowerCase());
      if (existing) existing.qty += q;
      else list.push({ deckName, qty: q });
    }
    if (list.length > 0) map.set(key, list);
  };

  for (const item of inventoryItems || []) {
    const qty = Number(item.quantity) || 0;
    if (qty <= 0) continue;

    const names = [item.englishName, item.canonicalName, item.name].filter(Boolean);
    for (const nm of names) {
      const norm = normalizeRiftboundName(nm);
      if (norm) {
        byName.set(norm, (byName.get(norm) || 0) + qty);
        mergeAssignments(assignmentsByName, norm, item.deckAssignments, qty);
      }
    }

    const ids = [item.externalIds?.dotggId, item.code, item.printedCode].filter(Boolean);
    for (const id of ids) {
      const upper = String(id).trim().toUpperCase();
      if (upper) {
        byId.set(upper, (byId.get(upper) || 0) + qty);
        mergeAssignments(assignmentsById, upper, item.deckAssignments, qty);
      }
    }
  }

  return { byName, byId, assignmentsByName, assignmentsById };
}

/**
 * Matches a DotGG meta deck against the user's Riftbound inventory.
 */
function matchInventoryToRiftboundDeck({ metaDeck, catalog, inventoryItems }) {
  const partitioned = partitionDotggDeck(metaDeck, catalog);
  const validation = validateRiftboundDeck(partitioned);
  const invLookup = buildInventoryLookup(inventoryItems);

  const legendEntry = partitioned.legend[0] || null;
  const legendCard = legendEntry?.card || null;

  const allSlots = [
    ...partitioned.legend.map((s) => ({ ...s, zone: 'legend' })),
    ...partitioned.chosenChampion.map((s) => ({ ...s, zone: 'chosenChampion' })),
    ...partitioned.mainboard.map((s) => ({ ...s, zone: 'mainboard' })),
    ...partitioned.runes.map((s) => ({ ...s, zone: 'runes' })),
    ...partitioned.battlefields.map((s) => ({ ...s, zone: 'battlefields' }))
  ];

  // Track consumed inventory per key so multiple zones don't double-count the same copy
  const consumedByKey = new Map();
  const ownedCards = [];
  const missingCards = [];
  let ownedCount = 0;
  let requiredCount = 0;
  let missingCostEur = 0;

  for (const slot of allSlots) {
    const reqQty = Number(slot.qty) || 1;
    requiredCount += reqQty;

    const norm = slot.normalizedName || normalizeRiftboundName(slot.name);
    const idUpper = String(slot.cardId || '').trim().toUpperCase();
    const matchKey = norm || idUpper;

    const currentDeckName = String(metaDeck.humanname || metaDeck.name || '').trim().toLowerCase();
    let totalAvailable = 0;
    let rawAssignments = [];
    if (norm && invLookup.byName.has(norm)) {
      totalAvailable = invLookup.byName.get(norm);
      rawAssignments = invLookup.assignmentsByName.get(norm) || [];
    } else if (idUpper && invLookup.byId.has(idUpper)) {
      totalAvailable = invLookup.byId.get(idUpper);
      rawAssignments = invLookup.assignmentsById.get(idUpper) || [];
    }

    const alreadyUsed = consumedByKey.get(matchKey) || 0;
    const remainingAvail = Math.max(0, totalAvailable - alreadyUsed);
    const ownedQty = Math.min(reqQty, remainingAvail);
    const missingQty = reqQty - ownedQty;
    consumedByKey.set(matchKey, alreadyUsed + ownedQty);

    const assignedDecks = rawAssignments
      .filter((a) => !currentDeckName || a.deckName.toLowerCase() !== currentDeckName)
      .map((a) => ({ deckName: a.deckName, qty: a.qty }));
    const assignedQty = assignedDecks.reduce((s, a) => s + a.qty, 0);
    const freeQty = Math.max(0, remainingAvail - assignedQty);
    const availabilityStatus = missingQty > 0
      ? 'missing'
      : freeQty >= reqQty
        ? 'free'
        : freeQty > 0
          ? 'partial_in_decks'
          : 'in_other_decks';

    ownedCount += ownedQty;

    if (ownedQty > 0) {
      ownedCards.push({
        cardId: slot.cardId,
        name: slot.name,
        ownedQty,
        freeQty,
        assignedQty,
        assignedDecks,
        availabilityStatus,
        requiredQty: reqQty,
        zone: slot.zone,
        imageUrl: slot.imageUrl || ''
      });
    }

    if (missingQty > 0) {
      const unitPriceEur = Number(slot.unitPriceEur || 0);
      const lineCost = Number((missingQty * unitPriceEur).toFixed(2));
      missingCostEur += lineCost;
      missingCards.push({
        cardId: slot.cardId,
        name: slot.name,
        missingQty,
        ownedQty,
        freeQty,
        assignedQty,
        assignedDecks,
        availabilityStatus: 'missing',
        requiredQty: reqQty,
        unitPriceEur,
        lineCostEur: lineCost,
        zone: slot.zone,
        imageUrl: slot.imageUrl || ''
      });
    }
  }

  const completionPct = requiredCount > 0 ? Math.round((ownedCount / requiredCount) * 100) : 0;

  return {
    id: String(metaDeck.slug || metaDeck.fingerprint || metaDeck.name || ''),
    slug: String(metaDeck.slug || ''),
    name: String(metaDeck.humanname || metaDeck.name || 'Riftbound Deck'),
    author: String(metaDeck.authornick || metaDeck.author || ''),
    date: metaDeck.date_edited || metaDeck.date || '',
    legendId: legendEntry?.cardId || metaDeck.leader || '',
    legendName: legendCard?.name || legendEntry?.name || String(metaDeck.leader || ''),
    legendImage: legendCard?.imageUrl || metaDeck.title_image || '',
    domains: legendCard?.domains || [],
    isTournament: Boolean(metaDeck.is_tournament),
    views: Number(metaDeck.views) || 0,
    format: metaDeck.format || '',
    sourceAttribution: metaDeck.sourceAttribution || 'DotGG (riftbound.gg)',
    ownedCount,
    requiredCount,
    completionPct,
    ownedCards,
    missingCards,
    missingCostEur: Number(missingCostEur.toFixed(2)),
    partitioned,
    validation
  };
}

/**
 * Deterministic card suggestions for a given Legend.
 */
function suggestRiftboundCardsForLegend({
  legendCard,
  catalog,
  inventoryItems = [],
  metaDecks = [],
  existingCardIds = [],
  mode = 'all'
}) {
  if (!legendCard || !catalog || !Array.isArray(catalog.cards)) {
    return [];
  }

  const invLookup = buildInventoryLookup(inventoryItems);
  const existingSet = new Set((existingCardIds || []).map((id) => String(id).trim().toUpperCase()));
  const legendDomains = legendCard.domains || [];
  const legendTags = new Set((legendCard.tags || []).map((t) => String(t).toLowerCase()));
  const legendKeywords = new Set((legendCard.keywords || []).map((k) => String(k).toLowerCase()));

  // Compute meta frequency for this legend
  const metaFreq = new Map();
  let matchingMetaCount = 0;
  for (const deck of metaDecks || []) {
    const leaderMatch =
      String(deck.leader || '').trim().toUpperCase() === legendCard.id.toUpperCase();
    if (!leaderMatch) continue;
    matchingMetaCount++;
    for (const cid of Object.keys(deck.deck || {})) {
      const up = cid.toUpperCase();
      metaFreq.set(up, (metaFreq.get(up) || 0) + 1);
    }
  }

  const candidates = [];
  for (const card of catalog.cards) {
    if (card.banned) continue;
    if (isType(card, 'Legend') || isType(card, 'Rune')) continue;
    if (existingSet.has(card.id.toUpperCase())) continue;
    if (!isDomainAllowed(card.domains, legendDomains)) continue;

    const norm = card.normalizedName;
    const ownedQty =
      (norm && invLookup.byName.get(norm)) ||
      invLookup.byId.get(card.id.toUpperCase()) ||
      0;

    if (mode === 'owned' && ownedQty <= 0) continue;

    let score = 10; // Base domain match
    const reasons = [];

    const sharedTags = (card.tags || []).filter((t) => legendTags.has(String(t).toLowerCase()));
    if (sharedTags.length > 0) {
      score += sharedTags.length * 18;
      reasons.push(`Tag: ${sharedTags.join(', ')}`);
    }

    const sharedKeywords = (card.keywords || []).filter((k) => legendKeywords.has(String(k).toLowerCase()));
    if (sharedKeywords.length > 0) {
      score += sharedKeywords.length * 12;
      reasons.push(`Keyword: ${sharedKeywords.join(', ')}`);
    }

    // Curve coherence (sweet spot 2-5 cost)
    if (card.cost !== null && card.cost >= 1 && card.cost <= 5) {
      score += 8;
    }

    // Meta frequency
    const freqCount = metaFreq.get(card.id.toUpperCase()) || 0;
    if (freqCount > 0 && matchingMetaCount > 0) {
      const pct = freqCount / matchingMetaCount;
      score += Math.round(pct * 40);
      reasons.push(`Meta ${Math.round(pct * 100)}%`);
    }

    if (ownedQty > 0) {
      score += 20;
      reasons.push(`Posseduta (${ownedQty}x)`);
    }

    const priceInfo = extractRiftboundPriceByFinish(card, 'nonfoil');
    candidates.push({
      cardId: card.id,
      name: card.name,
      type: card.type,
      supertype: card.supertype,
      domains: card.domains,
      cost: card.cost,
      power: card.power,
      might: card.might,
      keywords: card.keywords,
      tags: card.tags,
      imageUrl: card.imageUrl,
      unitPriceEur: priceInfo.unitPrice,
      ownedQty,
      score,
      reasons
    });
  }

  candidates.sort((a, b) => b.score - a.score || b.ownedQty - a.ownedQty || a.name.localeCompare(b.name));
  return candidates.slice(0, 40);
}

/**
 * Parses a pasted Riftbound decklist ("3 Card Name" or "3x Card Name" with optional zone headers).
 */
function parseRiftboundDeckText(rawText, catalog) {
  const lines = String(rawText || '').split(/\r?\n/);
  const partitioned = {
    legend: [],
    chosenChampion: [],
    mainboard: [],
    runes: [],
    battlefields: [],
    sideboard: []
  };
  const unmatched = [];
  let currentZone = null;

  const zoneHeaderMap = {
    legend: 'legend',
    legends: 'legend',
    champion: 'chosenChampion',
    'chosen champion': 'chosenChampion',
    main: 'mainboard',
    mainboard: 'mainboard',
    'main deck': 'mainboard',
    rune: 'runes',
    runes: 'runes',
    'rune deck': 'runes',
    battlefield: 'battlefields',
    battlefields: 'battlefields',
    side: 'sideboard',
    sideboard: 'sideboard',
    'side deck': 'sideboard'
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('//') || line.startsWith('#')) continue;

    const headerKey = line.replace(/[:\[\]]/g, '').trim().toLowerCase();
    if (zoneHeaderMap[headerKey]) {
      currentZone = zoneHeaderMap[headerKey];
      continue;
    }

    const match = line.match(/^(\d+)\s*[xX]?\s+(.+)$/);
    const qty = match ? Math.max(1, parseInt(match[1], 10) || 1) : 1;
    const cardToken = (match ? match[2] : line).trim();
    const card = resolveCardFromCatalog(cardToken, catalog);

    if (!card) {
      unmatched.push({ line, qty, token: cardToken });
      continue;
    }

    const entry = toSlotEntry(card, qty, card.id);
    if (currentZone && partitioned[currentZone]) {
      partitioned[currentZone].push(entry);
    } else if (isType(card, 'Legend')) {
      partitioned.legend.push(entry);
    } else if (isType(card, 'Rune')) {
      partitioned.runes.push(entry);
    } else if (isType(card, 'Battlefield')) {
      partitioned.battlefields.push(entry);
    } else if (partitioned.chosenChampion.length === 0 && isChampionCard(card)) {
      partitioned.chosenChampion.push({ ...entry, qty: 1 });
      if (qty > 1) {
        partitioned.mainboard.push({ ...entry, qty: qty - 1 });
      }
    } else {
      partitioned.mainboard.push(entry);
    }
  }

  return {
    partitioned,
    validation: validateRiftboundDeck(partitioned),
    unmatched
  };
}

module.exports = {
  partitionDotggDeck,
  validateRiftboundDeck,
  computeRecommendedRuneRatio,
  matchInventoryToRiftboundDeck,
  suggestRiftboundCardsForLegend,
  parseRiftboundDeckText,
  resolveCardFromCatalog
};
