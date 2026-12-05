/**
 * SEZIONE 4 — MOTORE META, SINERGIE STATISTICHE (PMI / LIFT) E KILLER FEATURE GAP ANALYSIS
 * - Nessuna deduzione NLP/LLM del testo regole (zero false sinergie).
 * - Calcolo statistico puro di Pointwise Mutual Information (PMI) e Lift su decklist reali.
 * - Gap Analysis: incrocio deterministico tra UserInventory (aggregato per CardConcept) + Mazzi Meta + Prezzi Marketplace.
 */

const { registry } = require('./contracts_and_registry');

function normalizeConceptKey(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function normalizePasscode(passcode) {
  const digits = String(passcode || '').replace(/\D/g, '');
  if (!digits || digits.length > 8) return '';
  return digits.padStart(8, '0');
}

/**
 * Estrae le carte di un mazzo dalle sezioni strutturate (main + extra + side opzionale)
 * oppure dal campo legacy flat `deck.cards`.
 */
function extractDeckEntries(deck, { includeSide = false } = {}) {
  const entries = [];
  if (deck && deck.sections && typeof deck.sections === 'object') {
    for (const c of deck.sections.main || []) {
      entries.push({ ...c, zone: 'main' });
    }
    for (const c of deck.sections.extra || []) {
      entries.push({ ...c, zone: 'extra' });
    }
    if (includeSide) {
      for (const c of deck.sections.side || []) {
        entries.push({ ...c, zone: 'side' });
      }
    }
    return entries;
  }

  for (const c of (deck && deck.cards) || []) {
    entries.push({ ...c, zone: c.zone || 'main' });
  }
  return entries;
}

/**
 * Calcola le sinergie statistiche (PMI e Lift) di una carta rispetto al corpus di decklist passato.
 * Match deterministico (passcode esatto o canonicalKey esatta — nessun fallback substring includes()).
 */
function computeStatisticalSynergies(targetCanonicalName, gameId = 'yugioh', decklists = []) {
  const decks = (Array.isArray(decklists) ? decklists : []).filter((d) => d.gameId === gameId);
  const totalDecks = decks.length;
  if (totalDecks === 0) {
    return { target: targetCanonicalName, synergies: [], decksAnalyzed: 0, decksContainingTarget: 0 };
  }

  const targetKey = normalizeConceptKey(targetCanonicalName);
  const targetPasscode = /^\d{4,8}$/.test(String(targetCanonicalName || '').trim())
    ? normalizePasscode(targetCanonicalName)
    : '';

  let decksWithA = 0;
  const countB = new Map();
  const countAB = new Map();
  const sumQtyB = new Map();
  const displayNameMap = new Map();

  for (const deck of decks) {
    const entries = extractDeckEntries(deck, { includeSide: false });
    const qtyByKeyInDeck = new Map();
    const passcodesInDeck = new Set();

    for (const c of entries) {
      const k = normalizeConceptKey(c.canonicalName);
      if (!k) continue;
      qtyByKeyInDeck.set(k, (qtyByKeyInDeck.get(k) || 0) + (Number(c.qty) || 1));
      if (!displayNameMap.has(k)) displayNameMap.set(k, c.canonicalName);
      const pc = normalizePasscode(c.passcode);
      if (pc) passcodesInDeck.add(pc);
    }

    for (const [k, qty] of qtyByKeyInDeck.entries()) {
      countB.set(k, (countB.get(k) || 0) + 1);
      sumQtyB.set(k, (sumQtyB.get(k) || 0) + qty);
    }

    const hasA =
      (targetPasscode && passcodesInDeck.has(targetPasscode)) ||
      (targetKey && qtyByKeyInDeck.has(targetKey));

    if (hasA) {
      decksWithA += 1;
      for (const k of qtyByKeyInDeck.keys()) {
        if (k === targetKey) continue;
        countAB.set(k, (countAB.get(k) || 0) + 1);
      }
    }
  }

  if (decksWithA === 0) {
    return {
      target: targetCanonicalName,
      decksAnalyzed: totalDecks,
      decksContainingTarget: 0,
      coldStartNotice: 'Carta non ancora presente in numero sufficiente nelle decklist torneo indicizzate (Cold Start).',
      synergies: []
    };
  }

  const pA = decksWithA / totalDecks;
  const synergies = [];

  for (const [kB, ab] of countAB.entries()) {
    const bTotal = countB.get(kB) || 1;
    const pB = bTotal / totalDecks;
    const pAB = ab / totalDecks;
    const lift = pAB / (pA * pB);
    const pmi = Math.log2(lift);
    const coPlayPct = Math.round((ab / decksWithA) * 100);
    const avgCopies = Number(((sumQtyB.get(kB) || ab) / bTotal).toFixed(1));

    synergies.push({
      canonicalName: displayNameMap.get(kB) || kB,
      coPlayPct,
      avgCopies,
      lift: Number(lift.toFixed(2)),
      pmi: Number(pmi.toFixed(2)),
      isArchetypeCore: lift > 1.25
    });
  }

  // Sort by PMI descending (puts true archetype synergies above generic staples), then coPlayPct
  synergies.sort((x, y) => y.pmi - x.pmi || y.coPlayPct - x.coPlayPct);

  return {
    target: targetCanonicalName,
    decksAnalyzed: totalDecks,
    decksContainingTarget: decksWithA,
    playRatePct: Number(((decksWithA / totalDecks) * 100).toFixed(1)),
    synergies: synergies.slice(0, 12)
  };
}

/**
 * Risolve una carta del mazzo contro l'indice inventario nell'ordine deterministico:
 *   1. passcode (8 cifre)
 *   2. exact canonicalKey
 *   3. exact aliasKey (nomi localizzati)
 * Nessun fallback substring `.includes()`.
 */
function resolveOwnedConcept(reqCard, conceptData, fallbackLowestPriceMap) {
  const cKey = normalizeConceptKey(reqCard.canonicalName);
  const pc = normalizePasscode(reqCard.passcode);

  // Rich structure from FourLevelCatalogStore.getConceptMapsForGapAnalysis()
  if (conceptData && conceptData.ownedByConceptId instanceof Map && conceptData.index) {
    const { byPasscode, byNormalizedCanonical, byNormalizedAlias } = conceptData.index;
    let conceptId = null;

    if (pc && byPasscode && byPasscode.has(pc)) {
      conceptId = byPasscode.get(pc);
    } else if (cKey && byNormalizedCanonical && byNormalizedCanonical.has(cKey)) {
      conceptId = byNormalizedCanonical.get(cKey);
    } else if (cKey && byNormalizedAlias && byNormalizedAlias.has(cKey)) {
      conceptId = byNormalizedAlias.get(cKey);
    }

    const userQty = conceptId ? (conceptData.ownedByConceptId.get(conceptId) || 0) : 0;
    const priceMap = conceptData.lowestPriceByConceptId || fallbackLowestPriceMap;
    const marketPrice = conceptId && priceMap instanceof Map ? (priceMap.get(conceptId) || 0) : 0;
    return { conceptId, userQty, marketPrice };
  }

  // Plain Map<normalizedCanonicalKey, qty> (direct unit test compatibility)
  if (conceptData instanceof Map) {
    const userQty = cKey ? (conceptData.get(cKey) || 0) : 0;
    const marketPrice =
      cKey && fallbackLowestPriceMap instanceof Map ? (fallbackLowestPriceMap.get(cKey) || 0) : 0;
    return { conceptId: cKey || null, userQty, marketPrice };
  }

  return { conceptId: null, userQty: 0, marketPrice: 0 };
}

/**
 * KILLER FEATURE — GAP ANALYSIS (Collezione -> Mazzo Meta)
 * Incrocia l'inventario dell'utente (aggregato per CardConcept) con le decklist fornite e calcola:
 * - % carte possedute (con breakdown Main / Extra)
 * - Carte mancanti e copie residue (rispettando maxCopiesPerConcept)
 * - Costo totale di mercato (€) per completare il mazzo
 */
function runDeckGapAnalysis(
  ownedConceptData,
  variantLowestPriceByConceptMap,
  decklists = [],
  options = {}
) {
  const {
    gameId = 'yugioh',
    minOwnershipPct = 0,
    includeSide = false,
    maxCopiesPerConcept: maxCopiesOverride
  } = options || {};

  const mod = registry.getModule(gameId);
  const maxCopiesPerConcept = Number(maxCopiesOverride) || mod?.deckValidator?.maxCopiesPerConcept || 3;
  const decks = (Array.isArray(decklists) ? decklists : []).filter((d) => d.gameId === gameId);

  const results = decks.map((deck) => {
    const rawEntries = extractDeckEntries(deck, { includeSide });

    // Aggrega copie richieste per concetto attraverso main + extra (+ side se abilitato)
    const aggregatedMap = new Map();
    for (const entry of rawEntries) {
      const pc = normalizePasscode(entry.passcode);
      const cKey = normalizeConceptKey(entry.canonicalName);
      const aggKey = pc ? `pc:${pc}` : `nm:${cKey}`;
      if (!cKey && !pc) continue;

      const qty = Math.max(1, Number(entry.qty) || 1);
      const existing = aggregatedMap.get(aggKey) || {
        canonicalName: entry.canonicalName,
        passcode: pc,
        estPriceEur: Number(entry.estPriceEur) || 1.50,
        mainQty: 0,
        extraQty: 0,
        sideQty: 0
      };

      if (entry.zone === 'extra') existing.extraQty += qty;
      else if (entry.zone === 'side') existing.sideQty += qty;
      else existing.mainQty += qty;

      if (!existing.passcode && pc) existing.passcode = pc;
      aggregatedMap.set(aggKey, existing);
    }

    let totalCopiesRequired = 0;
    let totalCopiesOwned = 0;
    let mainTotal = 0;
    let mainOwned = 0;
    let extraTotal = 0;
    let extraOwned = 0;
    let missingCostEur = 0;
    const missingCards = [];
    const ownedCards = [];

    for (const reqCard of aggregatedMap.values()) {
      const rawTotal = reqCard.mainQty + reqCard.extraQty + reqCard.sideQty;
      const reqQty = Math.min(rawTotal, maxCopiesPerConcept);

      // Ripartisci eventuale cap tra main -> extra -> side
      const effMain = Math.min(reqCard.mainQty, reqQty);
      const effExtra = Math.min(reqCard.extraQty, Math.max(0, reqQty - effMain));

      totalCopiesRequired += reqQty;
      mainTotal += effMain;
      extraTotal += effExtra;

      const { userQty, marketPrice } = resolveOwnedConcept(
        reqCard,
        ownedConceptData,
        variantLowestPriceByConceptMap
      );

      const usableQty = Math.min(reqQty, userQty);
      const missingQty = reqQty - usableQty;
      totalCopiesOwned += usableQty;

      const ownedForMain = Math.min(effMain, usableQty);
      const ownedForExtra = Math.min(effExtra, Math.max(0, usableQty - ownedForMain));
      mainOwned += ownedForMain;
      extraOwned += ownedForExtra;

      const unitPrice = Number(marketPrice || reqCard.estPriceEur || 1.50);

      if (usableQty > 0) {
        ownedCards.push({
          canonicalName: reqCard.canonicalName,
          passcode: reqCard.passcode || '',
          ownedQty: usableQty,
          requiredQty: reqQty,
          zone: effExtra > 0 && effMain === 0 ? 'extra' : 'main'
        });
      }

      if (missingQty > 0) {
        const lineCost = Number((missingQty * unitPrice).toFixed(2));
        missingCostEur += lineCost;
        missingCards.push({
          canonicalName: reqCard.canonicalName,
          passcode: reqCard.passcode || '',
          missingQty,
          requiredQty: reqQty,
          unitPriceEur: Number(unitPrice.toFixed(2)),
          lineCostEur: lineCost,
          zone: effExtra > 0 && effMain === 0 ? 'extra' : 'main'
        });
      }
    }

    const completionPct =
      totalCopiesRequired > 0 ? Math.round((totalCopiesOwned / totalCopiesRequired) * 100) : 0;

    return {
      deckId: deck.deckId,
      name: deck.name,
      tier: deck.tier,
      metaSharePct: deck.metaSharePct,
      format: deck.format,
      completionPct,
      ownedCopies: totalCopiesOwned,
      totalCopies: totalCopiesRequired,
      mainOwned,
      mainTotal,
      extraOwned,
      extraTotal,
      estimatedCostToCompleteEur: Number(missingCostEur.toFixed(2)),
      ownedCards,
      missingCards
    };
  });

  return results
    .filter((r) => r.completionPct >= minOwnershipPct)
    .sort((a, b) => b.completionPct - a.completionPct || a.estimatedCostToCompleteEur - b.estimatedCostToCompleteEur);
}

module.exports = {
  normalizeConceptKey,
  normalizePasscode,
  extractDeckEntries,
  computeStatisticalSynergies,
  runDeckGapAnalysis
};
