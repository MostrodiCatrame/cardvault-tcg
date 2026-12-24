/**
 * SEZIONE 4 — MOTORE META, SINERGIE STATISTICHE (PMI / LIFT) E KILLER FEATURE GAP ANALYSIS
 * - Calcolo statistico di Pointwise Mutual Information (PMI) e Lift su decklist reali quando il corpus è sufficiente (>= 2 deck).
 * - Fallback deterministico intelligente (catalogo locale + YGOPRODeck API con cache in memoria) quando il campione statistico è insufficiente (< 2 deck).
 * - Gap Analysis: incrocio deterministico e bilingue (IT/EN) tra UserInventory (aggregato per CardConcept) + Mazzi Meta/Rogue + Prezzi Marketplace.
 */

const { registry } = require('./contracts_and_registry');
const {
  GENERIC_STAPLES,
  normalizeCardName,
  normalizePasscode,
  getBilingualCandidateKeys,
  resolveCanonicalEnglishName,
  classifyGenericStaple,
  classifyFrameTypeZone,
  getOwnedGenericStaples,
  getCachedCardMetadata,
  resolveCardsMetadataBatch,
  fetchArchetypeCatalog,
  matchDeckCardToInventory
} = require('./meta_deck_repository');

const YGOPRODECK_API_BASE = 'https://db.ygoprodeck.com/api/v7/cardinfo.php';
const YGOPRODECK_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minuti
const YGOPRODECK_CACHE_MAX_ENTRIES = 200;
const YGOPRODECK_TIMEOUT_MS = 2500;
const MIN_DECKS_FOR_STATISTICAL = 2;

const ygoprodeckCache = new Map(); // cacheKey -> { expiresAt, data }

// Alias IT -> EN per archetipi, tipi mostro (race) e categorie comuni
const IT_TO_EN_TERM_ALIASES = {
  'foresta bianca': 'white forest',
  'bestie sacre': 'sacred beast',
  'bestia sacra': 'sacred beast',
  'marchiato': 'branded',
  'occhi blu': 'blue-eyes',
  'mago nero': 'dark magician',
  'drago cibernetico': 'cyber dragon',
  'trappolatrice': 'traptrix',
  'spettrolic': 'eldlich',
  'migrabrezza': 'floowandereeze',
  'assaltatrice del cielo': 'sky striker',
  'eroe': 'hero',
  'occhio di serpente': 'snake-eye',
  'incantatore': 'Spellcaster',
  'drago': 'Dragon',
  'demone': 'Fiend',
  'macchina': 'Machine',
  'guerriero': 'Warrior',
  'fata': 'Fairy',
  'bestia': 'Beast',
  'bestia guerriero': 'Beast-Warrior',
  'bestia alata': 'Winged Beast',
  'pianta': 'Plant',
  'insetto': 'Insect',
  'illusione': 'Illusion',
  'tuono': 'Thunder',
  'piro': 'Pyro',
  'roccia': 'Rock',
  'acqua': 'Aqua',
  'pesce': 'Fish',
  'rettile': 'Reptile',
  'dinosauro': 'Dinosaur',
  'psichico': 'Psychic',
  'cyberso': 'Cyberse',
  'wyrm': 'Wyrm',
  'fusione': 'fusion',
  'sincro': 'synchro',
  'rituale': 'ritual',
  'trappola': 'trap',
  'magia': 'spell'
};

const KNOWN_YGO_RACES = new Map(
  [
    'Aqua', 'Beast', 'Beast-Warrior', 'Creator-God', 'Cyberse', 'Dinosaur',
    'Divine-Beast', 'Dragon', 'Fairy', 'Fiend', 'Fish', 'Illusion', 'Insect',
    'Machine', 'Plant', 'Psychic', 'Pyro', 'Reptile', 'Rock', 'Sea Serpent',
    'Spellcaster', 'Thunder', 'Warrior', 'Winged Beast', 'Wyrm', 'Zombie'
  ].map((r) => [normalizeCardName(r), r])
);

const KNOWN_YGO_ATTRIBUTES = new Set(['DARK', 'LIGHT', 'FIRE', 'WATER', 'WIND', 'EARTH', 'DIVINE']);

const SUMMON_TYPE_MAP = {
  xyz: { ygoType: 'XYZ Monster', keywords: ['xyz', 'zeus', 'redoer', 'dweller', 'gustav', 'liebe', 'nova', 'infinity', 'rafflesia', 'pinguicula', 'nightingale', 'downerd'] },
  synchro: { ygoType: 'Synchro Monster', keywords: ['synchro', 'diabell', 'chaos angel', 'crimson dragon', 'blazar', 'formula synchron', 'coral dragon', 'stardust', 'swordsoul', 'baronne', 'centur ion'] },
  fusion: { ygoType: 'Fusion Monster', keywords: ['fusion', 'super polymerization', 'garura', 'mudragon', 'mirrorjade', 'albion', 'lubellion', 'phantom of yubel', 'azamina', 'armityle', 'chimeratech'] },
  link: { ygoType: 'Link Monster', keywords: ['link', 'little knight', 'masquerena', 'apollousa', 'accesscode', 'almiraj', 'knightmare', 'sera', 'muckraker', 'cross sheep', 'linkuriboh'] },
  ritual: { ygoType: 'Ritual Monster', keywords: ['ritual', 'voiceless voice', 'skull guardian', 'diviner of the herald', 'pre preparation'] }
};

function normalizeConceptKey(name) {
  return normalizeCardName(name);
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
 * Risolve metadati della query (nome EN/IT, archetipo, race, cardType, attribute)
 * usando il dizionario bilingue e l'eventuale FourLevelCatalogStore locale.
 */
function buildTargetProfile(targetCanonicalName, gameId, options = {}) {
  const rawTarget = String(targetCanonicalName || options.archetype || options.cardType || options.race || '').trim();
  const normRaw = normalizeConceptKey(rawTarget);
  const translatedTerm = IT_TO_EN_TERM_ALIASES[normRaw] || resolveCanonicalEnglishName(rawTarget);
  const normTranslated = normalizeConceptKey(translatedTerm);
  const candidateKeys = getBilingualCandidateKeys(rawTarget);
  if (normTranslated) candidateKeys.add(normTranslated);

  const targetPasscode = /^\d{4,8}$/.test(rawTarget) ? normalizePasscode(rawTarget) : '';

  let archetype = String(options.archetype || '').trim();
  let race = String(options.race || '').trim();
  let cardType = String(options.cardType || '').trim();
  let attribute = String(options.attribute || '').trim().toUpperCase();
  let matchedConcept = null;

  // Rileva automaticamente se la query è un Tipo mostro (race), un Attributo o una categoria di Evocazione
  if (!race && KNOWN_YGO_RACES.has(normTranslated)) {
    race = KNOWN_YGO_RACES.get(normTranslated);
  } else if (!race && KNOWN_YGO_RACES.has(normRaw)) {
    race = KNOWN_YGO_RACES.get(normRaw);
  }

  if (!attribute && KNOWN_YGO_ATTRIBUTES.has(rawTarget.toUpperCase())) {
    attribute = rawTarget.toUpperCase();
  }

  const summonKey = SUMMON_TYPE_MAP[normTranslated]
    ? normTranslated
    : SUMMON_TYPE_MAP[normRaw]
      ? normRaw
      : '';
  if (!cardType && summonKey) {
    cardType = summonKey;
  }

  // Arricchimento dal catalogo locale (FourLevelCatalogStore) se disponibile
  const conceptsList = options.store?.data?.concepts
    ? Object.values(options.store.data.concepts).filter((c) => c.gameId === gameId)
    : Array.isArray(options.concepts)
      ? options.concepts.filter((c) => !c.gameId || c.gameId === gameId)
      : [];

  for (const c of conceptsList) {
    const cKey = normalizeConceptKey(c.canonicalName);
    const cPc = normalizePasscode(c.passcode);
    const aliasKeys = Object.values(c.localizedNames || {}).map((a) => normalizeConceptKey(a));
    if (
      (targetPasscode && cPc === targetPasscode) ||
      candidateKeys.has(cKey) ||
      aliasKeys.some((ak) => candidateKeys.has(ak))
    ) {
      matchedConcept = c;
      if (cKey) candidateKeys.add(cKey);
      for (const ak of aliasKeys) {
        if (ak) candidateKeys.add(ak);
      }
      if (!archetype && c.archetype) archetype = String(c.archetype).trim();
      if (!attribute && c.attribute) attribute = String(c.attribute).trim().toUpperCase();
      if (!race && c.race) race = String(c.race).trim();
      break;
    }
  }

  // Se la query sembra un nome di archetipo tradotto (es. "Foresta Bianca" -> "white forest")
  if (!archetype && !race && !cardType && !attribute && !matchedConcept && IT_TO_EN_TERM_ALIASES[normRaw]) {
    archetype = IT_TO_EN_TERM_ALIASES[normRaw];
  }

  return {
    rawTarget,
    resolvedName: matchedConcept?.canonicalName || translatedTerm || rawTarget,
    normRaw,
    normTranslated,
    candidateKeys,
    targetPasscode: targetPasscode || normalizePasscode(matchedConcept?.passcode),
    archetype,
    race,
    cardType,
    summonKey,
    attribute,
    matchedConcept,
    conceptsList
  };
}

/**
 * Fallback deterministico locale (senza rete): cerca carte correlate nel catalogo locale
 * e nelle decklist per archetipo, tipo mostro (race), categoria (xyz/synchro/fusion/link/ritual),
 * attributo o keyword di supporto.
 */
function buildLocalDeterministicFallback(profile, decks, existingKeys = new Set(), maxResults = 12) {
  const results = [];
  const seen = new Set(existingKeys);
  const excludeKeys = new Set(profile.candidateKeys);

  const pushCandidate = (canonicalName, { coPlayPct = 45, avgCopies = 2, lift = 1.5, pmi = 0.58, isArchetypeCore = true, matchSource = 'local_deterministic' } = {}) => {
    const k = normalizeConceptKey(canonicalName);
    if (!k || seen.has(k) || excludeKeys.has(k)) return;
    seen.add(k);
    results.push({
      canonicalName,
      coPlayPct,
      avgCopies,
      lift: Number(lift.toFixed(2)),
      pmi: Number(pmi.toFixed(2)),
      isArchetypeCore,
      matchSource
    });
  };

  const normArchetype = normalizeConceptKey(profile.archetype || profile.normTranslated);
  const normRace = normalizeConceptKey(profile.race);
  const normCardType = normalizeConceptKey(profile.cardType);
  const normAttr = String(profile.attribute || '').toUpperCase();
  const summonInfo = profile.summonKey ? SUMMON_TYPE_MAP[profile.summonKey] : null;

  // 1. Ricerca nel catalogo locale FourLevelCatalogStore per archetipo, race, cardType, attribute o oracleText
  for (const c of profile.conceptsList) {
    if (results.length >= maxResults) break;
    const cName = c.canonicalName;
    const cKey = normalizeConceptKey(cName);
    if (!cKey || seen.has(cKey) || excludeKeys.has(cKey)) continue;

    const cArch = normalizeConceptKey(c.archetype);
    const cType = normalizeConceptKey(c.cardType);
    const cRace = normalizeConceptKey(c.race || c.cardType);
    const cAttr = String(c.attribute || '').toUpperCase();
    const cText = normalizeConceptKey(c.oracleText);

    if (normArchetype && (cArch === normArchetype || cKey.includes(normArchetype) || cText.includes(normArchetype))) {
      pushCandidate(cName, { coPlayPct: 68, avgCopies: 2.5, lift: 2.1, pmi: 1.07, isArchetypeCore: true, matchSource: 'local_catalog_archetype' });
    } else if (normRace && (cRace.includes(normRace) || cText.includes(normRace))) {
      pushCandidate(cName, { coPlayPct: 52, avgCopies: 2, lift: 1.6, pmi: 0.68, isArchetypeCore: false, matchSource: 'local_catalog_race' });
    } else if (normCardType && cType.includes(normCardType)) {
      pushCandidate(cName, { coPlayPct: 50, avgCopies: 1.5, lift: 1.55, pmi: 0.63, isArchetypeCore: false, matchSource: 'local_catalog_type' });
    } else if (normAttr && cAttr === normAttr) {
      pushCandidate(cName, { coPlayPct: 45, avgCopies: 2, lift: 1.4, pmi: 0.49, isArchetypeCore: false, matchSource: 'local_catalog_attribute' });
    }
  }

  // 2. Ricerca deterministica nel corpus decklist per keyword di archetipo/nome/categoria evocazione
  const searchTerms = [];
  if (normArchetype && normArchetype.length >= 3) searchTerms.push(normArchetype);
  if (profile.normTranslated && profile.normTranslated.length >= 3 && profile.normTranslated !== normArchetype) {
    searchTerms.push(profile.normTranslated);
  }
  const tokens = (profile.normTranslated || profile.normRaw || '')
    .split(' ')
    .filter((t) => t.length >= 4 && !['the', 'and', 'for', 'with', 'from', 'della', 'delle', 'degli'].includes(t));

  // Frequenza globale delle carte nel corpus per dare punteggi realistici
  const corpusCardStats = new Map();
  for (const deck of decks) {
    const entries = extractDeckEntries(deck, { includeSide: false });
    const deckNameNorm = normalizeConceptKey(`${deck.name} ${deck.tier}`);
    const deckMatchesSearch =
      searchTerms.some((term) => deckNameNorm.includes(term)) ||
      (summonInfo && deckNameNorm.includes(profile.summonKey));

    for (const c of entries) {
      const k = normalizeConceptKey(c.canonicalName);
      if (!k) continue;
      const stat = corpusCardStats.get(k) || {
        canonicalName: c.canonicalName,
        count: 0,
        qtySum: 0,
        matchedDeck: false,
        matchedCard: false
      };
      stat.count += 1;
      stat.qtySum += Number(c.qty) || 1;
      if (deckMatchesSearch) stat.matchedDeck = true;
      if (
        searchTerms.some((term) => k.includes(term)) ||
        (summonInfo && summonInfo.keywords.some((kw) => k.includes(kw))) ||
        (tokens.length > 0 && tokens.every((t) => k.includes(t)))
      ) {
        stat.matchedCard = true;
      }
      corpusCardStats.set(k, stat);
    }
  }

  const matchedCorpus = Array.from(corpusCardStats.values())
    .filter((s) => s.matchedCard || s.matchedDeck)
    .sort((a, b) => Number(b.matchedCard) - Number(a.matchedCard) || b.count - a.count);

  for (const stat of matchedCorpus) {
    if (results.length >= maxResults) break;
    const avgCopies = Number((stat.qtySum / Math.max(1, stat.count)).toFixed(1));
    const coPlayPct = stat.matchedCard ? 72 : 55;
    pushCandidate(stat.canonicalName, {
      coPlayPct,
      avgCopies,
      lift: stat.matchedCard ? 2.0 : 1.5,
      pmi: stat.matchedCard ? 1.0 : 0.58,
      isArchetypeCore: stat.matchedCard,
      matchSource: summonInfo ? 'local_corpus_type' : 'local_corpus_keyword'
    });
  }

  return results;
}

/**
 * Calcola le sinergie statistiche (PMI e Lift) di una carta, archetipo o tipo rispetto al corpus di decklist.
 * - Mantiene il calcolo statistico PMI/Lift puro quando almeno 2 decklist contengono il target.
 * - Supporta nomi EN, nomi IT (alias bilingue), passcode, archetipi e tipi (xyz/synchro/fusion/link/ritual).
 * - Se il campione statistico è insufficiente (< 2 deck), integra automaticamente il fallback deterministico locale.
 */
function computeStatisticalSynergies(targetCanonicalName, gameId = 'yugioh', decklists = [], options = {}) {
  const decks = (Array.isArray(decklists) ? decklists : []).filter((d) => d.gameId === gameId);
  const totalDecks = decks.length;
  const minDecksForStatistical = Number(options.minDecksForStatistical) || MIN_DECKS_FOR_STATISTICAL;
  const profile = buildTargetProfile(targetCanonicalName, gameId, options);

  if (totalDecks === 0) {
    const localFallback = buildLocalDeterministicFallback(profile, [], new Set(), 12);
    return {
      target: profile.rawTarget || targetCanonicalName,
      synergies: localFallback,
      decksAnalyzed: 0,
      decksContainingTarget: 0,
      ...(localFallback.length > 0 ? { fallbackUsed: true, fallbackSource: 'local_catalog' } : {})
    };
  }

  // Mappa rapida conceptMetadata dal catalogo locale per filtraggio per archetype/race/cardType/attribute
  const conceptByKey = new Map();
  for (const c of profile.conceptsList) {
    const k = normalizeConceptKey(c.canonicalName);
    if (k) conceptByKey.set(k, c);
  }

  const runPass = (mode) => {
    let decksWithA = 0;
    const countB = new Map();
    const countAB = new Map();
    const sumQtyB = new Map();
    const displayNameMap = new Map();

    const normArchetype = normalizeConceptKey(profile.archetype || profile.normTranslated);
    const summonInfo = profile.summonKey ? SUMMON_TYPE_MAP[profile.summonKey] : null;
    const normRace = normalizeConceptKey(profile.race);
    const normAttr = String(profile.attribute || '').toUpperCase();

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

      let hasA = false;
      const matchedKeysInDeck = new Set();

      if (mode === 'exact') {
        if (profile.targetPasscode && passcodesInDeck.has(profile.targetPasscode)) {
          hasA = true;
        }
        for (const ck of profile.candidateKeys) {
          if (qtyByKeyInDeck.has(ck)) {
            hasA = true;
            matchedKeysInDeck.add(ck);
          }
        }
      } else {
        // Modalità estesa: archetipo, nome parziale, tipo evocazione, race o attributo
        const deckNameNorm = normalizeConceptKey(`${deck.name} ${deck.tier}`);
        if (normArchetype && normArchetype.length >= 3 && deckNameNorm.includes(normArchetype)) {
          hasA = true;
        }
        if (summonInfo && deckNameNorm.includes(profile.summonKey)) {
          hasA = true;
        }

        for (const k of qtyByKeyInDeck.keys()) {
          const concept = conceptByKey.get(k);
          const isMatch =
            (normArchetype && normArchetype.length >= 3 && (k.includes(normArchetype) || normalizeConceptKey(concept?.archetype) === normArchetype)) ||
            (summonInfo && (summonInfo.keywords.some((kw) => k.includes(kw)) || normalizeConceptKey(concept?.cardType).includes(profile.summonKey))) ||
            (normRace && concept && normalizeConceptKey(concept.race || concept.cardType).includes(normRace)) ||
            (normAttr && concept && String(concept.attribute || '').toUpperCase() === normAttr);
          if (isMatch) {
            hasA = true;
            matchedKeysInDeck.add(k);
          }
        }
      }

      if (hasA) {
        decksWithA += 1;
        for (const k of qtyByKeyInDeck.keys()) {
          if (mode === 'exact' && (profile.candidateKeys.has(k) || matchedKeysInDeck.has(k))) continue;
          countAB.set(k, (countAB.get(k) || 0) + 1);
        }
      }
    }

    return { decksWithA, countB, countAB, sumQtyB, displayNameMap };
  };

  // 1. Prima proviamo il match esatto (passcode / canonicalName / alias bilingue IT<->EN)
  let stats = runPass('exact');
  let matchMode = 'exact';

  // 2. Se non troviamo abbastanza deck in exact match (es. ricerca per archetipo, nome parziale o tipo), proviamo modalità estesa
  if (stats.decksWithA === 0) {
    const broadStats = runPass('broad');
    if (broadStats.decksWithA > 0) {
      stats = broadStats;
      matchMode = 'broad';
    }
  }

  const synergies = [];
  const existingKeys = new Set();

  if (stats.decksWithA > 0) {
    const pA = stats.decksWithA / totalDecks;
    for (const [kB, ab] of stats.countAB.entries()) {
      const bTotal = stats.countB.get(kB) || 1;
      const pB = bTotal / totalDecks;
      const pAB = ab / totalDecks;
      const lift = pAB / (pA * pB);
      const pmi = Math.log2(lift);
      const coPlayPct = Math.round((ab / stats.decksWithA) * 100);
      const avgCopies = Number(((stats.sumQtyB.get(kB) || ab) / bTotal).toFixed(1));
      const canonicalName = stats.displayNameMap.get(kB) || kB;

      existingKeys.add(kB);
      synergies.push({
        canonicalName,
        coPlayPct,
        avgCopies,
        lift: Number(lift.toFixed(2)),
        pmi: Number(pmi.toFixed(2)),
        isArchetypeCore: lift > 1.25
      });
    }

    synergies.sort((x, y) => y.pmi - x.pmi || y.coPlayPct - x.coPlayPct);
  }

  // Se il campione statistico è sufficiente (>= 2 deck), ritorna PMI / Lift puro
  if (stats.decksWithA >= minDecksForStatistical && synergies.length > 0) {
    return {
      target: profile.rawTarget || targetCanonicalName,
      resolvedTarget: profile.resolvedName,
      matchMode,
      decksAnalyzed: totalDecks,
      decksContainingTarget: stats.decksWithA,
      playRatePct: Number(((stats.decksWithA / totalDecks) * 100).toFixed(1)),
      synergies: synergies.slice(0, 12)
    };
  }

  // Campione statistico insufficiente (0 o < 2 deck): attiva fallback deterministico locale
  const localFallback = buildLocalDeterministicFallback(profile, decks, existingKeys, 12 - Math.min(synergies.length, 6));
  const mergedSynergies = [...synergies.slice(0, 6), ...localFallback].slice(0, 12);

  const response = {
    target: profile.rawTarget || targetCanonicalName,
    resolvedTarget: profile.resolvedName,
    decksAnalyzed: totalDecks,
    decksContainingTarget: stats.decksWithA,
    playRatePct: Number(((stats.decksWithA / totalDecks) * 100).toFixed(1)),
    fallbackUsed: true,
    fallbackSource: stats.decksWithA > 0 ? 'statistical_plus_local_fallback' : 'local_deterministic',
    synergies: mergedSynergies
  };

  if (mergedSynergies.length === 0) {
    response.coldStartNotice = 'Carta non ancora presente in numero sufficiente nelle decklist torneo indicizzate (Cold Start).';
  }

  return response;
}

/**
 * Fetch con cache in memoria + timeout breve verso l'API pubblica YGOPRODeck v7.
 */
async function fetchYgoProDeckCached(queryParams) {
  const qs = new URLSearchParams(queryParams).toString();
  const cached = ygoprodeckCache.get(qs);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), YGOPRODECK_TIMEOUT_MS);

  try {
    const resp = await fetch(`${YGOPRODECK_API_BASE}?${qs}`, {
      signal: controller.signal,
      headers: { Accept: 'application/json' }
    });
    if (!resp.ok) {
      return [];
    }
    const json = await resp.json();
    const cards = Array.isArray(json?.data) ? json.data : [];

    if (ygoprodeckCache.size >= YGOPRODECK_CACHE_MAX_ENTRIES) {
      const oldestKey = ygoprodeckCache.keys().next().value;
      if (oldestKey) ygoprodeckCache.delete(oldestKey);
    }
    ygoprodeckCache.set(qs, {
      expiresAt: Date.now() + YGOPRODECK_CACHE_TTL_MS,
      data: cards
    });
    return cards;
  } catch (e) {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Motore sinergie asincrono completo:
 * 1. Esegue calcolo statistico PMI / Lift su corpus locale.
 * 2. Se `decksContainingTarget >= 2`, restituisce il risultato statistico puro (zero latenza di rete).
 * 3. Se il campione statistico è insufficiente (< 2 deck), integra un fallback deterministico
 *    interrogando l'API pubblica YGOPRODeck (`archetype=` / `race=` / `type=` / `fname=`) con cache in memoria.
 */
async function computeSynergiesWithFallback(targetCanonicalName, gameId = 'yugioh', decklists = [], options = {}) {
  const minDecksForStatistical = Number(options.minDecksForStatistical) || MIN_DECKS_FOR_STATISTICAL;
  const baseReport = computeStatisticalSynergies(targetCanonicalName, gameId, decklists, options);

  // Campione statistico sufficiente: mantieni PMI / Lift puro
  if (baseReport.decksContainingTarget >= minDecksForStatistical && baseReport.synergies.length > 0) {
    return baseReport;
  }

  // Fallback API YGOPRODeck solo per Yu-Gi-Oh! (e se non disabilitato da opzioni)
  if (gameId !== 'yugioh' || options.disableRemoteFallback === true || typeof fetch !== 'function') {
    return baseReport;
  }

  const profile = buildTargetProfile(targetCanonicalName, gameId, options);
  let remoteCards = [];
  let remoteSource = '';

  // 1. Se conosciamo già un archetipo esplicito, interroga ?archetype=
  if (profile.archetype) {
    remoteCards = await fetchYgoProDeckCached({ archetype: profile.archetype, num: '20', offset: '0' });
    if (remoteCards.length > 0) remoteSource = 'ygoprodeck_archetype';
  }

  // 2. Se la query è un Tipo mostro (race), interroga ?race=
  if (remoteCards.length === 0 && profile.race) {
    const params = { race: profile.race, num: '20', offset: '0' };
    if (profile.attribute) params.attribute = profile.attribute;
    remoteCards = await fetchYgoProDeckCached(params);
    if (remoteCards.length > 0) remoteSource = 'ygoprodeck_race';
  }

  // 3. Se la query è una categoria di evocazione (xyz/synchro/fusion/link/ritual), interroga ?type=
  if (remoteCards.length === 0 && profile.summonKey && SUMMON_TYPE_MAP[profile.summonKey]) {
    remoteCards = await fetchYgoProDeckCached({
      type: SUMMON_TYPE_MAP[profile.summonKey].ygoType,
      num: '20',
      offset: '0'
    });
    if (remoteCards.length > 0) remoteSource = 'ygoprodeck_type';
  }

  // 4. Altrimenti risolvi la carta su YGOPRODeck tramite fname= o id= e poi cerca per archetype= o race=
  if (remoteCards.length === 0 && (profile.resolvedName || profile.targetPasscode)) {
    const lookupParams = profile.targetPasscode
      ? { id: String(Number(profile.targetPasscode)) }
      : { fname: profile.resolvedName, num: '10', offset: '0' };
    const found = await fetchYgoProDeckCached(lookupParams);

    if (found.length > 0) {
      const primary = found.find((c) => profile.candidateKeys.has(normalizeConceptKey(c.name))) || found[0];
      if (primary.archetype) {
        const archCards = await fetchYgoProDeckCached({ archetype: primary.archetype, num: '20', offset: '0' });
        if (archCards.length > 0) {
          remoteCards = archCards;
          remoteSource = 'ygoprodeck_archetype';
        }
      }
      if (remoteCards.length === 0 && primary.race) {
        const raceParams = { race: primary.race, num: '20', offset: '0' };
        if (primary.attribute) raceParams.attribute = primary.attribute;
        const raceCards = await fetchYgoProDeckCached(raceParams);
        if (raceCards.length > 0) {
          remoteCards = raceCards;
          remoteSource = 'ygoprodeck_race';
        }
      }
      if (remoteCards.length === 0 && found.length > 1) {
        remoteCards = found;
        remoteSource = 'ygoprodeck_fname';
      }
    }
  }

  if (remoteCards.length === 0) {
    return baseReport;
  }

  // Unisci eventuali risultati statistici/locali con i risultati YGOPRODeck deduplicati
  const merged = [...(baseReport.synergies || [])];
  const seen = new Set(merged.map((s) => normalizeConceptKey(s.canonicalName)));
  const excludeKeys = new Set(profile.candidateKeys);

  for (const card of remoteCards) {
    if (merged.length >= 12) break;
    const name = String(card?.name || '').trim();
    const k = normalizeConceptKey(name);
    if (!k || seen.has(k) || excludeKeys.has(k)) continue;
    seen.add(k);

    const isArch = remoteSource === 'ygoprodeck_archetype';
    const isExtra = /fusion|synchro|xyz|link/i.test(String(card.type || ''));
    merged.push({
      canonicalName: name,
      coPlayPct: isArch ? 70 : 48,
      avgCopies: isExtra ? 1.5 : 2.5,
      lift: isArch ? 2.1 : 1.45,
      pmi: isArch ? 1.07 : 0.54,
      isArchetypeCore: isArch,
      matchSource: remoteSource
    });
  }

  const finalReport = {
    ...baseReport,
    fallbackUsed: true,
    fallbackSource: baseReport.decksContainingTarget > 0 ? `statistical_plus_${remoteSource}` : remoteSource,
    synergies: merged.slice(0, 12)
  };
  if (finalReport.synergies.length > 0) {
    delete finalReport.coldStartNotice;
  }
  return finalReport;
}

/**
 * Risolve una carta del mazzo contro l'indice inventario in modo robusto (passcode, nome normalizzato, alias bilingue IT/EN).
 */
function resolveOwnedConcept(reqCard, conceptData, fallbackLowestPriceMap) {
  return matchDeckCardToInventory(reqCard, conceptData, fallbackLowestPriceMap);
}

/**
 * Calcola il `buildabilityScore` (0-100) deterministico basato su:
 * - Numero carte core possedute (50%)
 * - Copertura playset sulle carte core (max 3x per concetto) (30%)
 * - Staple generiche disponibili in inventario per coprire gli slot liberi (20%)
 */
function computeBuildabilityScore(cardBreakdown, stapleSummary = null) {
  let coreOwnedCopies = 0;
  let coreTotalCopies = 0;
  let corePlaysetSum = 0;
  let corePlaysetWeight = 0;
  let stapleOwnedCopies = 0;
  let stapleTotalCopies = 0;

  for (const item of cardBreakdown) {
    const req = Math.max(1, Math.min(3, Number(item.requiredQty) || 1));
    const owned = Math.max(0, Math.min(req, Number(item.ownedQty) || 0));
    const isStaple = Boolean(classifyGenericStaple(item));
    if (isStaple) {
      stapleOwnedCopies += owned;
      stapleTotalCopies += req;
    } else {
      coreOwnedCopies += owned;
      coreTotalCopies += req;
      corePlaysetSum += (owned / req) * req;
      corePlaysetWeight += req;
    }
  }

  // Se il mazzo è composto solo da carte staple (caso limite), usa il totale come core
  const effCoreOwned = coreTotalCopies > 0 ? coreOwnedCopies : stapleOwnedCopies;
  const effCoreTotal = coreTotalCopies > 0 ? coreTotalCopies : stapleTotalCopies;
  const coreDenominator = Math.max(effCoreTotal, 18);
  const coreRatio = coreDenominator > 0 ? effCoreOwned / coreDenominator : 0;

  const playsetDenominator = Math.max(corePlaysetWeight, 18);
  const playsetRatio = playsetDenominator > 0 ? corePlaysetSum / playsetDenominator : coreRatio;

  const stapleSlotsTarget = Math.max(stapleTotalCopies, 12);
  const invStaplesAvailable = stapleSummary
    ? Math.min(stapleSlotsTarget, (stapleSummary.ownedMainCopies || 0) + Math.min(3, stapleSummary.ownedExtraCopies || 0))
    : stapleOwnedCopies;
  const stapleSlotsCovered = Math.min(stapleSlotsTarget, Math.max(stapleOwnedCopies, invStaplesAvailable));
  const stapleRatio = stapleSlotsTarget > 0 ? stapleSlotsCovered / stapleSlotsTarget : 0;

  const rawScore = coreRatio * 50 + playsetRatio * 30 + stapleRatio * 20;
  const buildabilityScore = Math.round(Math.min(100, Math.max(0, rawScore)));

  return {
    buildabilityScore,
    buildabilityBreakdown: {
      coreOwnedCopies: effCoreOwned,
      coreTotalCopies: effCoreTotal,
      playsetCoveragePct: Math.round(playsetRatio * 100),
      stapleSlotsCovered,
      stapleSlotsTarget
    }
  };
}

/**
 * KILLER FEATURE — GAP ANALYSIS (Collezione -> Mazzo Meta & Rogue)
 * Incrocia l'inventario dell'utente (aggregato per CardConcept) con le decklist fornite e calcola:
 * - % carte possedute (con breakdown Main / Extra)
 * - Carte mancanti e copie residue (rispettando maxCopiesPerConcept)
 * - Costo totale di mercato (€) per completare il mazzo
 * - buildabilityScore (0-100) e source ('curated' | 'dynamic')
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
    maxCopiesPerConcept: maxCopiesOverride,
    stapleSummary: providedStapleSummary = null
  } = options || {};

  const mod = registry.getModule(gameId);
  const maxCopiesPerConcept = Number(maxCopiesOverride) || mod?.deckValidator?.maxCopiesPerConcept || 3;
  const decks = (Array.isArray(decklists) ? decklists : []).filter((d) => !d.gameId || d.gameId === gameId);
  const stapleSummary =
    providedStapleSummary ||
    (gameId === 'yugioh' ? getOwnedGenericStaples(ownedConceptData, variantLowestPriceByConceptMap) : null);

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
    const cardBreakdown = [];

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

      // Risolvi assegnazioni deck (copie libere vs impegnate in altri deck)
      const pcNorm = normalizePasscode(reqCard.passcode);
      const cKeyNorm = normalizeConceptKey(reqCard.canonicalName);
      const idx = ownedConceptData?.index || {};
      const resolvedCid =
        (pcNorm && idx.byPasscode?.get(pcNorm)) ||
        (cKeyNorm && idx.byNormalizedCanonical?.get(cKeyNorm)) ||
        (cKeyNorm && idx.byNormalizedAlias?.get(cKeyNorm)) ||
        null;
      const rawAssign =
        (resolvedCid && ownedConceptData?.assignmentsByConceptId?.get(resolvedCid)) ||
        (cKeyNorm && ownedConceptData?.assignmentsByNormalizedCanonical?.get(cKeyNorm)) ||
        [];
      const currentDeckLower = String(deck.name || '').trim().toLowerCase();
      const assignedDecks = rawAssign
        .filter((a) => !currentDeckLower || a.deckName.toLowerCase() !== currentDeckLower)
        .map((a) => ({ deckName: a.deckName, qty: a.qty }));
      const assignedQty = assignedDecks.reduce((s, a) => s + a.qty, 0);
      const freeQty = Math.max(0, userQty - assignedQty);
      const availabilityStatus = missingQty > 0
        ? 'missing'
        : freeQty >= reqQty
          ? 'free'
          : freeQty > 0
            ? 'partial_in_decks'
            : 'in_other_decks';

      const ownedForMain = Math.min(effMain, usableQty);
      const ownedForExtra = Math.min(effExtra, Math.max(0, usableQty - ownedForMain));
      mainOwned += ownedForMain;
      extraOwned += ownedForExtra;

      const unitPrice = Number(marketPrice || reqCard.estPriceEur || 1.50);

      cardBreakdown.push({
        canonicalName: reqCard.canonicalName,
        passcode: reqCard.passcode || '',
        ownedQty: usableQty,
        freeQty,
        assignedQty,
        assignedDecks,
        availabilityStatus,
        requiredQty: reqQty
      });

      if (usableQty > 0) {
        ownedCards.push({
          canonicalName: reqCard.canonicalName,
          passcode: reqCard.passcode || '',
          ownedQty: usableQty,
          freeQty,
          assignedQty,
          assignedDecks,
          availabilityStatus,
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
          ownedQty: usableQty,
          freeQty,
          assignedQty,
          assignedDecks,
          availabilityStatus: 'missing',
          requiredQty: reqQty,
          unitPriceEur: Number(unitPrice.toFixed(2)),
          lineCostEur: lineCost,
          zone: effExtra > 0 && effMain === 0 ? 'extra' : 'main'
        });
      }
    }

    const completionPct =
      totalCopiesRequired > 0 ? Math.round((totalCopiesOwned / totalCopiesRequired) * 100) : 0;
    const { buildabilityScore, buildabilityBreakdown } = computeBuildabilityScore(
      cardBreakdown,
      stapleSummary
    );

    return {
      deckId: deck.deckId,
      name: deck.name,
      archetype: deck.archetype || '',
      source: deck.source === 'dynamic' ? 'dynamic' : 'curated',
      tier: deck.tier,
      metaSharePct: deck.metaSharePct,
      format: deck.format,
      completionPct,
      buildabilityScore,
      buildabilityBreakdown,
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
    .sort(
      (a, b) =>
        b.buildabilityScore - a.buildabilityScore ||
        b.completionPct - a.completionPct ||
        a.estimatedCostToCompleteEur - b.estimatedCostToCompleteEur
    );
}

/**
 * Determina il numero di copie consigliato per una carta di archetipo nella sintesi deterministica.
 */
function recommendArchetypeCardQty(card) {
  const tp = String(card?.type || '').toLowerCase();
  const zone = card?.zone || classifyFrameTypeZone(card?.frameType, tp);
  if (zone === 'extra') {
    return 1;
  }
  if (tp.includes('spell')) return 3;
  if (tp.includes('trap')) return 2;
  if (tp.includes('normal monster')) return 2;
  if (tp.includes('ritual')) return 2;
  const lvl = Number(card?.level);
  if (Number.isFinite(lvl) && lvl > 0 && lvl <= 4) return 3;
  if (Number.isFinite(lvl) && lvl >= 7) return 2;
  return 2;
}

/**
 * Priorità euristica deterministica per selezionare le carte più giocabili di un archetipo.
 */
function scoreArchetypeCardPriority(card, ownedQty = 0) {
  const tp = String(card?.type || '').toLowerCase();
  let score = ownedQty > 0 ? 100 + Math.min(3, ownedQty) * 20 : 0;
  if (tp.includes('effect monster') || tp.includes('tuner')) score += 40;
  else if (tp.includes('spell')) score += 38;
  else if (tp.includes('pendulum')) score += 32;
  else if (tp.includes('ritual')) score += 26;
  else if (tp.includes('trap')) score += 22;
  else if (tp.includes('normal monster')) score += 15;
  const lvl = Number(card?.level);
  if (Number.isFinite(lvl) && lvl > 0 && lvl <= 4) score += 12;
  return score;
}

/**
 * Sintetizza al volo una decklist completa (40 Main + fino a 15 Extra) per qualsiasi archetipo:
 * Carte possedute dell'archetipo + Carte mancanti dell'archetipo dal catalogo remoto + Staple possedute/mancanti.
 */
function synthesizeDynamicDeck(
  archetypeName,
  archetypeCards = [],
  ownedConceptData,
  variantLowestPriceByConceptMap,
  stapleSummary = null,
  options = {}
) {
  const cleanName = String(archetypeName || '').trim();
  const slug = normalizeConceptKey(cleanName).replace(/\s+/g, '_') || 'archetype';
  const targetMainSize = Number(options.targetMainSize) || 40;
  const targetExtraSize = Number(options.targetExtraSize) || 15;
  const maxCoreMain = Number(options.maxCoreMain) || 26;

  const mainCandidates = [];
  const extraCandidates = [];
  const seenKeys = new Set();

  for (const card of archetypeCards) {
    if (!card || !card.canonicalName) continue;
    const pc = normalizePasscode(card.passcode);
    const k = pc ? `pc:${pc}` : `nm:${normalizeConceptKey(card.canonicalName)}`;
    if (seenKeys.has(k)) continue;
    seenKeys.add(k);

    const { userQty, marketPrice } = matchDeckCardToInventory(
      card,
      ownedConceptData,
      variantLowestPriceByConceptMap
    );
    const zone = card.zone || classifyFrameTypeZone(card.frameType, card.type);
    const enriched = {
      canonicalName: card.canonicalName,
      passcode: pc,
      estPriceEur: Number(marketPrice || card.estPriceEur || 1.5),
      type: card.type || '',
      frameType: card.frameType || '',
      level: card.level ?? null,
      zone,
      ownedQty: userQty,
      priority: scoreArchetypeCardPriority(card, userQty)
    };
    if (zone === 'extra') extraCandidates.push(enriched);
    else mainCandidates.push(enriched);
  }

  mainCandidates.sort((a, b) => b.priority - a.priority || a.canonicalName.localeCompare(b.canonicalName));
  extraCandidates.sort((a, b) => b.priority - a.priority || a.canonicalName.localeCompare(b.canonicalName));

  const mainSection = [];
  const extraSection = [];
  const usedNames = new Set();
  let mainCount = 0;
  let extraCount = 0;

  // 1. Core Main Deck dell'archetipo (carte possedute + carte mancanti chiave fino a maxCoreMain)
  for (const c of mainCandidates) {
    if (mainCount >= maxCoreMain) break;
    const baseQty = recommendArchetypeCardQty(c);
    const desiredQty = c.ownedQty > 0 ? Math.min(3, Math.max(Math.min(3, c.ownedQty), baseQty)) : baseQty;
    const qty = Math.min(desiredQty, maxCoreMain - mainCount);
    if (qty <= 0) continue;
    mainSection.push({
      canonicalName: c.canonicalName,
      passcode: c.passcode,
      qty,
      estPriceEur: c.estPriceEur
    });
    usedNames.add(normalizeConceptKey(c.canonicalName));
    mainCount += qty;
  }

  // 2. Slot liberi Main Deck -> prima Staple generiche possedute in inventario
  const ownedMainStaples = stapleSummary?.mainStaples || [];
  for (const st of ownedMainStaples) {
    if (mainCount >= targetMainSize) break;
    const k = normalizeConceptKey(st.canonicalName);
    if (usedNames.has(k)) continue;
    const qty = Math.min(st.usableQty || 1, st.recommendedQty || 3, targetMainSize - mainCount);
    if (qty <= 0) continue;
    mainSection.push({
      canonicalName: st.canonicalName,
      passcode: st.passcode,
      qty,
      estPriceEur: st.unitPriceEur || 1.5
    });
    usedNames.add(k);
    mainCount += qty;
  }

  // 3. Se Main < 40, completa con altre carte dell'archetipo disponibili o staple standard
  if (mainCount < targetMainSize) {
    for (const st of GENERIC_STAPLES) {
      if (mainCount >= targetMainSize) break;
      if (st.zone !== 'main') continue;
      const k = normalizeConceptKey(st.canonicalName);
      if (usedNames.has(k)) continue;
      const qty = Math.min(st.recommendedQty || 3, targetMainSize - mainCount);
      if (qty <= 0) continue;
      mainSection.push({
        canonicalName: st.canonicalName,
        passcode: normalizePasscode(st.passcode),
        qty,
        estPriceEur: st.estPriceEur || 1.5
      });
      usedNames.add(k);
      mainCount += qty;
    }
  }

  // 4. Extra Deck dell'archetipo (possedute + mancanti fino a 12-15)
  const maxCoreExtra = Math.min(targetExtraSize, 12);
  for (const c of extraCandidates) {
    if (extraCount >= maxCoreExtra) break;
    const desiredQty = c.ownedQty > 0 ? Math.min(3, Math.max(1, Math.min(2, c.ownedQty))) : 2;
    const qty = Math.min(desiredQty, maxCoreExtra - extraCount);
    if (qty <= 0) continue;
    extraSection.push({
      canonicalName: c.canonicalName,
      passcode: c.passcode,
      qty,
      estPriceEur: c.estPriceEur
    });
    usedNames.add(normalizeConceptKey(c.canonicalName));
    extraCount += qty;
  }

  // 5. Completa Extra Deck con Generic Extra possedute in inventario
  const ownedExtraStaples = stapleSummary?.extraStaples || [];
  for (const st of ownedExtraStaples) {
    if (extraCount >= targetExtraSize) break;
    const k = normalizeConceptKey(st.canonicalName);
    if (usedNames.has(k)) continue;
    const qty = Math.min(st.usableQty || 1, 1, targetExtraSize - extraCount);
    if (qty <= 0) continue;
    extraSection.push({
      canonicalName: st.canonicalName,
      passcode: st.passcode,
      qty,
      estPriceEur: st.unitPriceEur || 2.0
    });
    usedNames.add(k);
    extraCount += qty;
  }

  // 6. Se Extra ha ancora spazio (< 12), aggiungi top generic extra di riferimento
  const minTargetExtra = Math.min(targetExtraSize, 12);
  if (extraCount < minTargetExtra) {
    for (const st of GENERIC_STAPLES) {
      if (extraCount >= minTargetExtra) break;
      if (st.zone !== 'extra') continue;
      const k = normalizeConceptKey(st.canonicalName);
      if (usedNames.has(k)) continue;
      extraSection.push({
        canonicalName: st.canonicalName,
        passcode: normalizePasscode(st.passcode),
        qty: 1,
        estPriceEur: st.estPriceEur || 2.0
      });
      usedNames.add(k);
      extraCount += 1;
    }
  }

  return {
    deckId: `dyn_${slug}`,
    gameId: options.gameId || 'yugioh',
    name: `${cleanName} (Dynamic)`,
    archetype: cleanName,
    source: 'dynamic',
    tier: 'Dynamic / On-Demand',
    metaSharePct: 0,
    format: options.format || 'TCG',
    sections: {
      main: mainSection,
      extra: extraSection,
      side: []
    }
  };
}

/**
 * Estrae le carte possedute dall'inventario (FourLevelCatalogStore) per l'analisi archetipi.
 */
function extractOwnedConceptsList(ownedConceptData, store, gameId) {
  const concepts = [];
  if (!ownedConceptData || !(ownedConceptData.ownedByConceptId instanceof Map)) {
    return concepts;
  }
  const conceptMap = store?.data?.concepts || {};
  const priceMap = ownedConceptData.lowestPriceByConceptId;

  for (const [conceptId, qty] of ownedConceptData.ownedByConceptId.entries()) {
    if (!qty || qty <= 0) continue;
    const c = conceptMap[conceptId];
    if (!c) continue;
    if (gameId && c.gameId && c.gameId !== gameId) continue;
    concepts.push({
      conceptId,
      canonicalName: c.canonicalName || '',
      localizedNames: c.localizedNames || {},
      passcode: normalizePasscode(c.passcode),
      archetype: c.archetype || null,
      cardType: c.cardType || '',
      race: c.race || '',
      attribute: c.attribute || '',
      qty: Number(qty) || 0,
      marketPrice: priceMap instanceof Map ? Number(priceMap.get(conceptId) || 0) : 0
    });
  }
  return concepts;
}

/**
 * Verifica se un archetipo è già rappresentato da una decklist curata in `meta_decks_<game>.json`.
 */
function isArchetypeCoveredByCurated(archetypeName, curatedDecks = []) {
  const normArch = normalizeConceptKey(archetypeName);
  if (!normArch) return false;
  for (const d of curatedDecks) {
    const deckNameNorm = normalizeConceptKey(`${d.name || ''} ${d.archetype || ''}`);
    if (deckNameNorm.includes(normArch)) return true;
  }
  return false;
}

/**
 * Motore Dinamico di Ranking & Sintesi On-Demand (`GET /api/arch/gap-analysis`):
 * - Risolve in batch i metadati delle carte possedute (cache in memoria 24h).
 * - Raggruppa l'inventario per `archetype`, fondendo mazzi curati e archetipi scoperti dinamicamente.
 * - Calcola e ordina tutti i candidati per `buildabilityScore` (0-100).
 * - Se `options.query` (`?q=`) è specificato, sintetizza al volo la decklist completa anche con 0-2 carte possedute.
 */
async function runDynamicDeckGapAnalysis(
  ownedConceptData,
  variantLowestPriceByConceptMap,
  curatedDecks = [],
  options = {}
) {
  const {
    gameId = 'yugioh',
    minOwnershipPct = 0,
    includeSide = false,
    format = '',
    query = '',
    store = null,
    disableRemoteLookup = false,
    maxDynamicArchetypes = 8
  } = options || {};

  const stapleSummary =
    gameId === 'yugioh'
      ? getOwnedGenericStaples(ownedConceptData, variantLowestPriceByConceptMap)
      : { mainStaples: [], extraStaples: [], ownedMainCopies: 0, ownedExtraCopies: 0, totalOwnedCopies: 0 };

  const stapleCoverage = {
    ownedMainStapleCopies: stapleSummary.ownedMainCopies,
    ownedExtraStapleCopies: stapleSummary.ownedExtraCopies,
    totalStapleCopies: stapleSummary.totalOwnedCopies,
    freeSlotCoveragePct: Math.min(100, Math.round((stapleSummary.ownedMainCopies / 12) * 100))
  };

  // Non-Yu-Gi-Oh!: fallback diretto al motore curato con buildabilityScore
  if (gameId !== 'yugioh') {
    const decks = runDeckGapAnalysis(ownedConceptData, variantLowestPriceByConceptMap, curatedDecks, {
      gameId,
      minOwnershipPct,
      includeSide,
      stapleSummary
    });
    return { decks, discoveredArchetypes: [], stapleCoverage };
  }

  // 1. Estrai carte possedute e risolvi metadati in batch (cache 24h, query remota solo per non-cached)
  const ownedConcepts = extractOwnedConceptsList(ownedConceptData, store, gameId);
  const metadataMap = await resolveCardsMetadataBatch(ownedConcepts, {
    disableRemote: disableRemoteLookup
  });

  // 2. Raggruppa inventario per archetipo
  const archetypeGroups = new Map(); // normArchetype -> { archetypeName, ownedDistinct, ownedCopies, cards }
  for (const item of ownedConcepts) {
    const meta = metadataMap.get(item.conceptId) || getCachedCardMetadata(item) || null;
    const archetype = meta?.archetype || item.archetype || null;
    if (!archetype) continue;
    const normArch = normalizeConceptKey(archetype);
    if (!normArch) continue;

    const group = archetypeGroups.get(normArch) || {
      archetypeName: archetype,
      ownedDistinct: 0,
      ownedCopies: 0,
      cards: []
    };
    group.ownedDistinct += 1;
    group.ownedCopies += Math.min(3, item.qty);
    group.cards.push({
      canonicalName: meta?.canonicalName || item.canonicalName,
      passcode: meta?.passcode || item.passcode,
      type: meta?.type || item.cardType || '',
      frameType: meta?.frameType || '',
      zone: meta?.zone || classifyFrameTypeZone(meta?.frameType, meta?.type || item.cardType),
      level: meta?.level ?? null,
      estPriceEur: meta?.estPriceEur || item.marketPrice || 1.5,
      ownedQty: item.qty
    });
    archetypeGroups.set(normArch, group);
  }

  const discoveredArchetypes = Array.from(archetypeGroups.values())
    .sort((a, b) => b.ownedCopies - a.ownedCopies || b.ownedDistinct - a.ownedDistinct)
    .map((g) => ({
      archetype: g.archetypeName,
      ownedDistinctCards: g.ownedDistinct,
      ownedPlaysetCopies: g.ownedCopies
    }));

  // 3. Modalità Ricerca On-Demand (?q=<archetipo_o_carta>)
  const cleanQuery = String(query || '').trim();
  if (cleanQuery) {
    const normQuery = normalizeConceptKey(cleanQuery);
    const translatedQuery = IT_TO_EN_TERM_ALIASES[normQuery] || resolveCanonicalEnglishName(cleanQuery);
    const normTranslated = normalizeConceptKey(translatedQuery);
    const queryKeys = new Set([normQuery, normTranslated].filter(Boolean));

    // 3a. Cerca eventuali mazzi curati che matchano la query (nome deck, archetipo o carta contenuta)
    const matchingCurated = curatedDecks.filter((deck) => {
      const deckNameNorm = normalizeConceptKey(`${deck.name || ''} ${deck.archetype || ''}`);
      for (const qk of queryKeys) {
        if (qk.length >= 2 && deckNameNorm.includes(qk)) return true;
      }
      const entries = extractDeckEntries(deck, { includeSide: false });
      return entries.some((e) => {
        const ek = normalizeConceptKey(e.canonicalName);
        for (const qk of queryKeys) {
          if (ek === qk || (qk.length >= 4 && ek.includes(qk))) return true;
        }
        return false;
      });
    });

    // 3b. Scarica catalogo remoto dell'archetipo (cache 24h) e sintetizza la decklist completa on-demand
    const catalog = await fetchArchetypeCatalog(translatedQuery || cleanQuery, {
      disableRemote: disableRemoteLookup
    });

    const candidateDecks = matchingCurated.map((d) => ({ ...d, source: 'curated' }));

    if (catalog.cards.length > 0) {
      const dynamicDeck = synthesizeDynamicDeck(
        catalog.archetypeName || translatedQuery || cleanQuery,
        catalog.cards,
        ownedConceptData,
        variantLowestPriceByConceptMap,
        stapleSummary,
        { gameId, format: format || 'TCG' }
      );
      candidateDecks.push(dynamicDeck);
    } else if (archetypeGroups.has(normTranslated) || archetypeGroups.has(normQuery)) {
      // Fallback offline se abbiamo comunque carte locali di quell'archetipo
      const grp = archetypeGroups.get(normTranslated) || archetypeGroups.get(normQuery);
      const dynamicDeck = synthesizeDynamicDeck(
        grp.archetypeName,
        grp.cards,
        ownedConceptData,
        variantLowestPriceByConceptMap,
        stapleSummary,
        { gameId, format: format || 'TCG' }
      );
      candidateDecks.push(dynamicDeck);
    }

    const decks = runDeckGapAnalysis(ownedConceptData, variantLowestPriceByConceptMap, candidateDecks, {
      gameId,
      minOwnershipPct: 0, // In ricerca on-demand mostra sempre il risultato anche con 0-2 carte
      includeSide,
      stapleSummary
    });

    return {
      decks,
      query: cleanQuery,
      resolvedArchetype: catalog.archetypeName || translatedQuery || cleanQuery,
      discoveredArchetypes,
      stapleCoverage
    };
  }

  // 4. Modalità Ranking Automatico "Cosa posso costruire" (curati + archetipi scoperti dinamicamente)
  const dynamicArchetypeCandidates = Array.from(archetypeGroups.values())
    .filter((g) => !isArchetypeCoveredByCurated(g.archetypeName, curatedDecks))
    .sort((a, b) => b.ownedCopies - a.ownedCopies || b.ownedDistinct - a.ownedDistinct)
    .slice(0, maxDynamicArchetypes);

  const synthesizedDynamicDecks = [];
  if (dynamicArchetypeCandidates.length > 0) {
    const catalogs = await Promise.all(
      dynamicArchetypeCandidates.map(async (group) => {
        const cat = await fetchArchetypeCatalog(group.archetypeName, {
          disableRemote: disableRemoteLookup
        });
        return { group, cat };
      })
    );

    for (const { group, cat } of catalogs) {
      // Unisci catalogo remoto con eventuali carte locali dell'archetipo
      const mergedCards = cat.cards.length > 0 ? cat.cards : group.cards;
      if (mergedCards.length === 0) continue;
      synthesizedDynamicDecks.push(
        synthesizeDynamicDeck(
          cat.archetypeName || group.archetypeName,
          mergedCards,
          ownedConceptData,
          variantLowestPriceByConceptMap,
          stapleSummary,
          { gameId, format: format || 'TCG' }
        )
      );
    }
  }

  const allCandidateDecks = [
    ...curatedDecks.map((d) => ({ ...d, source: 'curated' })),
    ...synthesizedDynamicDecks
  ];

  const decks = runDeckGapAnalysis(ownedConceptData, variantLowestPriceByConceptMap, allCandidateDecks, {
    gameId,
    minOwnershipPct,
    includeSide,
    stapleSummary
  });

  return {
    decks,
    discoveredArchetypes,
    stapleCoverage
  };
}

module.exports = {
  normalizeConceptKey,
  normalizePasscode,
  extractDeckEntries,
  computeStatisticalSynergies,
  computeSynergiesWithFallback,
  computeBuildabilityScore,
  synthesizeDynamicDeck,
  runDeckGapAnalysis,
  runDynamicDeckGapAnalysis
};
