/**
 * Repository e Cache in memoria + Turso (app_kv) per Decklist Meta & Rogue TCG
 * - Carica il dataset locale strutturato (seed statico dal repo: `meta_decks_<gameId>.json`).
 * - Gestisce cache in memoria con TTL e persistenza opzionale su Turso (`app_kv`) senza scrivere file su disco.
 * - Fornisce normalizzazione bilingue (IT/EN), alias canonici e matching robusto tra inventario utente e decklist.
 */

const fs = require('fs');
const path = require('path');
const dbClient = require('../db/client');

const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000; // 6 ore
const DEFAULT_MIN_OWNERSHIP_PCT = 25; // Soglia suggerita/configurabile (25-30%) per includere mazzi parziali e Rogue
const CARD_METADATA_TTL_MS = 24 * 60 * 60 * 1000; // 24 ore
const CARD_METADATA_MISS_TTL_MS = 60 * 60 * 1000; // 1 ora per cache negativa
const RANKING_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minuti (invalidata ad ogni aggiunta carta)
const YGOPRODECK_API_BASE = 'https://db.ygoprodeck.com/api/v7/cardinfo.php';
const YGOPRODECK_BATCH_TIMEOUT_MS = 4000;

/**
 * Set curato di staple generiche comuni Yu-Gi-Oh! (handtrap, boardbreaker, utility, generic extra)
 * per calcolare la copertura degli slot liberi e sintetizzare decklist complete.
 */
const GENERIC_STAPLES = [
  // Handtraps
  { canonicalName: 'Ash Blossom & Joyous Spring', passcode: '14558127', category: 'handtrap', zone: 'main', recommendedQty: 3, estPriceEur: 3.5 },
  { canonicalName: 'Infinite Impermanence', passcode: '10045474', category: 'handtrap', zone: 'main', recommendedQty: 3, estPriceEur: 5.0 },
  { canonicalName: 'Effect Veiler', passcode: '97268402', category: 'handtrap', zone: 'main', recommendedQty: 3, estPriceEur: 1.5 },
  { canonicalName: 'Nibiru, the Primal Being', passcode: '27204311', category: 'handtrap', zone: 'main', recommendedQty: 2, estPriceEur: 3.0 },
  { canonicalName: 'Droll & Lock Bird', passcode: '94145021', category: 'handtrap', zone: 'main', recommendedQty: 3, estPriceEur: 2.0 },
  { canonicalName: 'Ghost Ogre & Snow Rabbit', passcode: '59438930', category: 'handtrap', zone: 'main', recommendedQty: 2, estPriceEur: 1.5 },
  { canonicalName: 'Ghost Belle & Haunted Mansion', passcode: '73642296', category: 'handtrap', zone: 'main', recommendedQty: 2, estPriceEur: 1.5 },
  { canonicalName: 'Dimension Shifter', passcode: '91800273', category: 'handtrap', zone: 'main', recommendedQty: 3, estPriceEur: 2.0 },
  { canonicalName: 'Ghost Mourner & Moonlit Chill', passcode: '52038441', category: 'handtrap', zone: 'main', recommendedQty: 2, estPriceEur: 1.5 },
  { canonicalName: 'Mulcharmy Fuwalos', passcode: '42141493', category: 'handtrap', zone: 'main', recommendedQty: 3, estPriceEur: 12.0 },
  { canonicalName: 'Mulcharmy Purulia', passcode: '84192580', category: 'handtrap', zone: 'main', recommendedQty: 2, estPriceEur: 10.0 },
  { canonicalName: 'D.D. Crow', passcode: '24508238', category: 'handtrap', zone: 'main', recommendedQty: 2, estPriceEur: 1.0 },
  { canonicalName: 'Bystial Magnamhut', passcode: '33854624', category: 'handtrap', zone: 'main', recommendedQty: 1, estPriceEur: 3.0 },
  { canonicalName: 'Bystial Druiswurm', passcode: '6637331', category: 'handtrap', zone: 'main', recommendedQty: 1, estPriceEur: 4.0 },

  // Boardbreakers & Utility
  { canonicalName: 'Called by the Grave', passcode: '24224830', category: 'boardbreaker', zone: 'main', recommendedQty: 1, estPriceEur: 1.5 },
  { canonicalName: 'Crossout Designator', passcode: '65681983', category: 'boardbreaker', zone: 'main', recommendedQty: 3, estPriceEur: 6.0 },
  { canonicalName: 'Triple Tactics Talent', passcode: '25311006', category: 'boardbreaker', zone: 'main', recommendedQty: 2, estPriceEur: 8.0 },
  { canonicalName: 'Triple Tactics Thrust', passcode: '35269904', category: 'boardbreaker', zone: 'main', recommendedQty: 2, estPriceEur: 10.0 },
  { canonicalName: 'Super Polymerization', passcode: '48130397', category: 'boardbreaker', zone: 'main', recommendedQty: 3, estPriceEur: 4.0 },
  { canonicalName: 'Forbidden Droplet', passcode: '24299458', category: 'boardbreaker', zone: 'main', recommendedQty: 3, estPriceEur: 5.0 },
  { canonicalName: 'Evenly Matched', passcode: '15693423', category: 'boardbreaker', zone: 'main', recommendedQty: 3, estPriceEur: 2.0 },
  { canonicalName: 'Dark Ruler No More', passcode: '54693926', category: 'boardbreaker', zone: 'main', recommendedQty: 3, estPriceEur: 1.5 },
  { canonicalName: 'Lightning Storm', passcode: '14532163', category: 'boardbreaker', zone: 'main', recommendedQty: 2, estPriceEur: 3.0 },
  { canonicalName: "Harpie's Feather Duster", passcode: '18144506', category: 'boardbreaker', zone: 'main', recommendedQty: 1, estPriceEur: 2.0 },
  { canonicalName: 'Raigeki', passcode: '12580477', category: 'boardbreaker', zone: 'main', recommendedQty: 1, estPriceEur: 1.5 },
  { canonicalName: 'Cosmic Cyclone', passcode: '08267140', category: 'boardbreaker', zone: 'main', recommendedQty: 3, estPriceEur: 1.0 },
  { canonicalName: 'Book of Moon', passcode: '14087893', category: 'boardbreaker', zone: 'main', recommendedQty: 3, estPriceEur: 0.8 },
  { canonicalName: 'Book of Eclipse', passcode: '35480699', category: 'boardbreaker', zone: 'main', recommendedQty: 3, estPriceEur: 1.2 },
  { canonicalName: 'Pot of Prosperity', passcode: '84211599', category: 'utility', zone: 'main', recommendedQty: 1, estPriceEur: 6.0 },
  { canonicalName: 'Pot of Extravagance', passcode: '49238328', category: 'utility', zone: 'main', recommendedQty: 3, estPriceEur: 2.0 },
  { canonicalName: 'Pot of Duality', passcode: '98645731', category: 'utility', zone: 'main', recommendedQty: 3, estPriceEur: 1.0 },
  { canonicalName: 'Foolish Burial', passcode: '81439173', category: 'utility', zone: 'main', recommendedQty: 1, estPriceEur: 1.0 },
  { canonicalName: 'Terraforming', passcode: '73628505', category: 'utility', zone: 'main', recommendedQty: 1, estPriceEur: 1.0 },
  { canonicalName: 'One for One', passcode: '2295440', category: 'utility', zone: 'main', recommendedQty: 1, estPriceEur: 1.0 },
  { canonicalName: 'Reinforcement of the Army', passcode: '32807846', category: 'utility', zone: 'main', recommendedQty: 1, estPriceEur: 0.8 },
  { canonicalName: 'Solemn Judgment', passcode: '41420027', category: 'boardbreaker', zone: 'main', recommendedQty: 3, estPriceEur: 2.0 },
  { canonicalName: 'Solemn Strike', passcode: '40605147', category: 'boardbreaker', zone: 'main', recommendedQty: 3, estPriceEur: 1.5 },
  { canonicalName: 'Dimensional Barrier', passcode: '83326048', category: 'boardbreaker', zone: 'main', recommendedQty: 3, estPriceEur: 1.0 },
  { canonicalName: 'Skill Drain', passcode: '82732705', category: 'boardbreaker', zone: 'main', recommendedQty: 1, estPriceEur: 2.0 },

  // Generic Extra Deck
  { canonicalName: 'S:P Little Knight', passcode: '29301450', category: 'generic_extra', zone: 'extra', recommendedQty: 1, estPriceEur: 15.0 },
  { canonicalName: 'I:P Masquerena', passcode: '65741786', category: 'generic_extra', zone: 'extra', recommendedQty: 1, estPriceEur: 3.0 },
  { canonicalName: 'Accesscode Talker', passcode: '86066372', category: 'generic_extra', zone: 'extra', recommendedQty: 1, estPriceEur: 5.0 },
  { canonicalName: 'Divine Arsenal AA-ZEUS - Sky Thunder', passcode: '90448279', category: 'generic_extra', zone: 'extra', recommendedQty: 1, estPriceEur: 8.0 },
  { canonicalName: 'Chaos Angel', passcode: '22850702', category: 'generic_extra', zone: 'extra', recommendedQty: 1, estPriceEur: 15.0 },
  { canonicalName: 'Knightmare Phoenix', passcode: '2857636', category: 'generic_extra', zone: 'extra', recommendedQty: 1, estPriceEur: 1.0 },
  { canonicalName: 'Knightmare Unicorn', passcode: '38342335', category: 'generic_extra', zone: 'extra', recommendedQty: 1, estPriceEur: 1.5 },
  { canonicalName: 'Knightmare Cerberus', passcode: '75452921', category: 'generic_extra', zone: 'extra', recommendedQty: 1, estPriceEur: 1.0 },
  { canonicalName: 'Salamangreat Almiraj', passcode: '60303245', category: 'generic_extra', zone: 'extra', recommendedQty: 1, estPriceEur: 1.5 },
  { canonicalName: "Elder Entity N'tss", passcode: '80532587', category: 'generic_extra', zone: 'extra', recommendedQty: 1, estPriceEur: 1.5 },
  { canonicalName: 'Garura, Wings of Resonant Life', passcode: '11765832', category: 'generic_extra', zone: 'extra', recommendedQty: 1, estPriceEur: 6.0 },
  { canonicalName: 'Mudragon of the Swamp', passcode: '54757758', category: 'generic_extra', zone: 'extra', recommendedQty: 1, estPriceEur: 1.0 },
  { canonicalName: 'Underworld Goddess of the Closed World', passcode: '98127546', category: 'generic_extra', zone: 'extra', recommendedQty: 1, estPriceEur: 2.5 },
  { canonicalName: 'Ty-PHON - Sky Crisis', passcode: '93039339', category: 'generic_extra', zone: 'extra', recommendedQty: 1, estPriceEur: 12.0 },
  { canonicalName: 'Number 41: Bagooska the Terribly Tired Tapir', passcode: '90590303', category: 'generic_extra', zone: 'extra', recommendedQty: 1, estPriceEur: 1.5 },
  { canonicalName: 'Abyss Dweller', passcode: '21044178', category: 'generic_extra', zone: 'extra', recommendedQty: 1, estPriceEur: 1.5 },
  { canonicalName: 'Cross-Sheep', passcode: '50277355', category: 'generic_extra', zone: 'extra', recommendedQty: 1, estPriceEur: 1.0 },
  { canonicalName: 'Relinquished Anima', passcode: '94259633', category: 'generic_extra', zone: 'extra', recommendedQty: 1, estPriceEur: 1.5 },
  { canonicalName: 'Dharc the Dark Charmer, Gloomy', passcode: '73309655', category: 'generic_extra', zone: 'extra', recommendedQty: 1, estPriceEur: 1.5 },
  { canonicalName: 'Apollousa, Bow of the Goddess', passcode: '4280258', category: 'generic_extra', zone: 'extra', recommendedQty: 1, estPriceEur: 4.0 }
];

/**
 * Normalizza un nome carta rimuovendo accenti/diacritici, punteggiatura, maiuscole e spazi multipli.
 */
function normalizeCardName(name) {
  return String(name || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * Normalizza un passcode Yu-Gi-Oh! a 8 cifre (zero-padded).
 */
function normalizePasscode(passcode) {
  const digits = String(passcode || '').replace(/\D/g, '');
  if (!digits || digits.length > 8) return '';
  return digits.padStart(8, '0');
}

/**
 * Mappa bilingue curata EN -> alias IT (e varianti ortografiche comuni) per carte staple e archetipi chiave.
 * L'indice inverso (IT -> EN e EN -> tutti gli alias) viene costruito automaticamente all'avvio.
 */
const BILINGUAL_CARD_ALIASES = {
  // Handtraps & Staples
  'Ash Blossom & Joyous Spring': ['Fioritura di Cenere & Gioiosa Primavera', 'Fioritura di Cenere e Gioiosa Primavera'],
  'Infinite Impermanence': ['Impermanenza Infinita'],
  'Effect Veiler': ['Dissimulatore di Effetto'],
  'Nibiru, the Primal Being': ['Nibiru, l Essere Primordiale', 'Nibiru l Essere Primordiale'],
  'Droll & Lock Bird': ['Uccello Droll & Serratura', 'Uccello Droll e Serratura'],
  'Ghost Ogre & Snow Rabbit': ['Orco Fantasma & Coniglio della Neve'],
  'Ghost Belle & Haunted Mansion': ['Bella Fantasma & Maniero Infestato'],
  'Called by the Grave': ['Richiamato dalla Tomba'],
  'Crossout Designator': ['Designatore di Crossout'],
  'Super Polymerization': ['Super Polimerizzazione'],
  'Triple Tactics Talent': ['Talento delle Tattiche Triple'],
  'Triple Tactics Thrust': ['Spinta delle Tattiche Triple'],
  'Evenly Matched': ['Scontro ad Armi Pari'],
  'Cosmic Cyclone': ['Ciclone Cosmico'],
  'Dimensional Barrier': ['Barriera Dimensionale'],
  'Dark Ruler No More': ['Nessun Sovrano Oscuro'],
  'Lightning Storm': ['Tempesta di Fulmini'],
  "Harpie's Feather Duster": ['Spolverino dell Arpia'],
  'Raigeki': ['Raigeki'],
  'Terraforming': ['Terraformare'],
  'One for One': ['Uno per Uno'],
  'Foolish Burial': ['Sepoltura Sciocca'],
  'Pot of Prosperity': ['Giara della Prosperita'],
  'Pot of Extravagance': ['Giara della Stravaganza'],
  'Pot of Duality': ['Giara della Dualita'],
  'Solemn Judgment': ['Giudizio Solenne'],
  'Solemn Strike': ['Colpo Solenne'],
  'Skill Drain': ['Risucchia Abilita'],
  'Dimension Shifter': ['Spostatore Dimensionale'],
  'Book of Moon': ['Libro della Luna'],
  'Book of Eclipse': ['Libro dell Eclissi'],
  'S:P Little Knight': ['S:P Piccola Cavaliere'],
  'I:P Masquerena': ['I:P Masquerena'],
  'Apollousa, Bow of the Goddess': ['Apollousa, Arco della Dea'],
  'Accesscode Talker': ['Codificatore Trasmittente Accesso'],
  'Divine Arsenal AA-ZEUS - Sky Thunder': ['Arsenale Divino AA-ZEUS - Tuono del Cielo'],
  'Chaos Angel': ['Angelo del Caos'],
  'Knightmare Phoenix': ['Cavaliere dell Incubo Fenice'],
  'Knightmare Unicorn': ['Cavaliere dell Incubo Unicorno'],
  'Salamangreat Almiraj': ['Salamagna Almiraj'],
  'Elder Entity N\'tss': ['Entita Antica N tss'],
  'Garura, Wings of Resonant Life': ['Garura, Ali della Vita Risonante'],

  // White Forest / Foresta Bianca & Azamina / Sinful Spoils
  'Astellar of the White Forest': ['Astellar della Foresta Bianca'],
  'Elzette of the White Forest': ['Elzette della Foresta Bianca'],
  'Silvy of the White Forest': ['Silvy della Foresta Bianca'],
  'Rucia of the White Forest': ['Rucia della Foresta Bianca'],
  'Tales of the White Forest': ['Racconti della Foresta Bianca'],
  'Scourge of the White Forest': ['Flagello della Foresta Bianca'],
  'Woes of the White Forest': ['Guai della Foresta Bianca'],
  'Diabell, Queen of the White Forest': ['Diabell, Regina della Foresta Bianca'],
  'Rciela, Sinister Soul of the White Forest': ['Rciela, Anima Sinistra della Foresta Bianca'],
  'Silvera, Wolf Tamer of the White Forest': ['Silvera, Domatrice di Lupi della Foresta Bianca'],
  'Diabellstar the Black Witch': ['Diabellstar la Strega Nera'],
  'Deception of the Sinful Spoils': ['Inganno delle Spoglie del Peccato'],
  'The Hallowed Azamina': ['La Sacra Azamina'],
  'WANTED: Seeker of Sinful Spoils': ['RICERCATA: Cercatrice delle Spoglie del Peccato'],
  'Original Sinful Spoils - Snake-Eye': ['Spoglie del Peccato Originali - Occhio di Serpente'],
  'Azamina Ilia Silvia': ['Azamina Ilia Silvia'],
  'Azamina Mu Rcielago': ['Azamina Mu Rcielago'],
  'Azamina Sol Erysichthon': ['Azamina Sol Erysichthon'],

  // Sacred Beasts / Bestie Sacre
  'Raviel, Lord of Phantasms': ['Raviel, il Signore dei Fantasmi'],
  'Raviel, Lord of Phantasms - Shimmering Scraper': ['Raviel, il Signore dei Fantasmi - Raschiatore Scintillante'],
  'Hamon, Lord of Striking Thunder': ['Hamon, il Signore del Tuono Fragoroso'],
  'Uria, Lord of Searing Flames': ['Uria, il Signore delle Fiamme Ardenti'],
  'Dark Beckoning Beast': ['Bestia Evocatrice Oscura'],
  'Chaos Summoning Beast': ['Bestia Evocatrice del Caos'],
  'Dark Summoning Beast': ['Bestia dell Evocazione Oscura'],
  'Chaos Core': ['Nucleo del Caos'],
  'Opening of the Spirit Gates': ['Apertura delle Porte dello Spirito'],
  'Fallen Paradise': ['Paradiso Caduto'],
  'Dimension Fusion Destruction': ['Distruzione Fusione Dimensionale'],
  'Cerulean Skyfire': ['Fuoco Celeste Ceruleo'],
  'Hyper Blaze': ['Iper Fiammata'],
  'Awakening of the Sacred Beasts': ['Risveglio delle Bestie Sacre'],
  'Armityle the Chaos Phantasm': ['Armityle il Fantasma del Caos'],
  'Armityle the Chaos Phantasm - Phantom of Fury': ['Armityle il Fantasma del Caos - Fantasma della Furia'],
  'Phantasm Emperor Trilojig': ['Imperatore Fantasma Trilojig'],

  // Evergreen / Meta / Rogue Archetypes
  'Blue-Eyes White Dragon': ['Drago Bianco Occhi Blu'],
  'Blue-Eyes Alternative White Dragon': ['Drago Bianco Alternativo Occhi Blu'],
  'Dark Magician': ['Mago Nero'],
  'Dark Magician Girl': ['Ragazza Maga Nera'],
  'Fallen of Albaz': ['Caduto di Albaz'],
  'Aluber the Jester of Despia': ['Aluber il Giullare di Dispia'],
  'Branded Fusion': ['Fusione Marchiata'],
  'Mirrorjade the Iceblade Dragon': ['Specchiogiada il Drago Lama di Ghiaccio'],
  'Cyber Dragon': ['Drago Cibernetico'],
  'Cyber Dragon Core': ['Nucleo Drago Cibernetico'],
  'Cyber Dragon Herz': ['Drago Cibernetico Herz'],
  'Cyber Dragon Infinity': ['Drago Cibernetico Infinito'],
  'Cyber Dragon Nova': ['Drago Cibernetico Nova'],
  'Cyber Emergency': ['Emergenza Cibernetica'],
  'Overload Fusion': ['Fusione Sovraccarico'],
  'Power Bond': ['Vincolo di Potere'],
  'Eldlich the Golden Lord': ['Spettrolic il Signore Dorato', 'Eldlich il Signore Dorato'],
  'Cursed Eldland': ['Terra Dorata Maledetta'],
  'Traptrix Sera': ['Trappolatrice Sera'],
  'Traptrix Myrmeleo': ['Trappolatrice Myrmeleo'],
  'Traptrix Mantis': ['Trappolatrice Mantis'],
  'Traptrix Rafflesia': ['Trappolatrice Rafflesia'],
  'Floowandereeze & Robina': ['Migrabrezza & Robina'],
  'Floowandereeze & Eglen': ['Migrabrezza & Eglen'],
  'Floowandereeze & Empen': ['Migrabrezza & Empen'],
  'Sky Striker Ace - Raye': ['Assaltatrice del Cielo Asso - Raye'],
  'Sky Striker Mobilize - Engage!': ['Assaltatrice del Cielo Mobilitazione - Ingaggio!'],
  'Yubel': ['Yubel'],
  'Spirit of Yubel': ['Spirito di Yubel'],
  'Phantom of Yubel': ['Fantasma di Yubel'],
  'Nightmare Throne': ['Trono dell Incubo'],
  'Nightmare Pain': ['Dolore dell Incubo']
};

// Indice bidirezionale: normalizedKey -> { canonicalEn, allKeys: Set<string> }
const _aliasLookup = new Map();
for (const [enName, itAliases] of Object.entries(BILINGUAL_CARD_ALIASES)) {
  const enKey = normalizeCardName(enName);
  const allKeys = new Set([enKey]);
  for (const alias of itAliases) {
    const aKey = normalizeCardName(alias);
    if (aKey) allKeys.add(aKey);
  }
  const record = { canonicalEn: enName, enKey, allKeys };
  for (const k of allKeys) {
    _aliasLookup.set(k, record);
  }
}

/**
 * Restituisce tutti gli alias normalizzati (EN + IT) associati a un nome carta.
 */
function getBilingualCandidateKeys(name) {
  const norm = normalizeCardName(name);
  if (!norm) return new Set();
  const rec = _aliasLookup.get(norm);
  if (rec) return new Set(rec.allKeys);
  return new Set([norm]);
}

/**
 * Risolve un eventuale nome italiano/alias nel nome canonico EN conosciuto, altrimenti ritorna l'originale.
 */
function resolveCanonicalEnglishName(name) {
  const norm = normalizeCardName(name);
  const rec = _aliasLookup.get(norm);
  return rec ? rec.canonicalEn : String(name || '').trim();
}

// Indici rapidi per il riconoscimento delle staple generiche (per nome normalizzato/alias e passcode)
const _stapleByName = new Map();
const _stapleByPasscode = new Map();
for (const staple of GENERIC_STAPLES) {
  const pc = normalizePasscode(staple.passcode);
  const entry = { ...staple, passcode: pc };
  if (pc) _stapleByPasscode.set(pc, entry);
  for (const k of getBilingualCandidateKeys(staple.canonicalName)) {
    _stapleByName.set(k, entry);
  }
}

/**
 * Verifica se una carta (nome, alias IT/EN o oggetto carta con passcode/canonicalName) è una staple generica.
 */
function classifyGenericStaple(cardOrName) {
  if (!cardOrName) return null;
  if (typeof cardOrName === 'string') {
    const pc = normalizePasscode(cardOrName);
    if (pc && _stapleByPasscode.has(pc)) return _stapleByPasscode.get(pc);
    for (const k of getBilingualCandidateKeys(cardOrName)) {
      if (_stapleByName.has(k)) return _stapleByName.get(k);
    }
    return null;
  }
  const pc = normalizePasscode(cardOrName.passcode);
  if (pc && _stapleByPasscode.has(pc)) return _stapleByPasscode.get(pc);
  const names = [
    cardOrName.canonicalName,
    cardOrName.name,
    ...Object.values(cardOrName.localizedNames || {})
  ];
  for (const n of names) {
    if (!n) continue;
    for (const k of getBilingualCandidateKeys(n)) {
      if (_stapleByName.has(k)) return _stapleByName.get(k);
    }
  }
  return null;
}

/**
 * Calcola le staple generiche possedute nell'inventario utente e la copertura degli slot liberi.
 */
function getOwnedGenericStaples(ownedConceptData, fallbackLowestPriceMap) {
  const mainStaples = [];
  const extraStaples = [];
  let ownedMainCopies = 0;
  let ownedExtraCopies = 0;

  for (const staple of GENERIC_STAPLES) {
    const { conceptId, userQty, marketPrice } = matchDeckCardToInventory(
      staple,
      ownedConceptData,
      fallbackLowestPriceMap
    );
    if (userQty <= 0) continue;
    const usableQty = Math.min(userQty, staple.recommendedQty || 3);
    const item = {
      canonicalName: staple.canonicalName,
      passcode: normalizePasscode(staple.passcode),
      category: staple.category,
      zone: staple.zone,
      recommendedQty: staple.recommendedQty,
      ownedQty: userQty,
      usableQty,
      conceptId: conceptId || null,
      unitPriceEur: Number(marketPrice || staple.estPriceEur || 1.5)
    };
    if (staple.zone === 'extra') {
      extraStaples.push(item);
      ownedExtraCopies += usableQty;
    } else {
      mainStaples.push(item);
      ownedMainCopies += usableQty;
    }
  }

  // Ordina priorizzando handtrap -> boardbreaker -> utility e copie possedute decrescenti
  const catOrder = { handtrap: 0, boardbreaker: 1, utility: 2, generic_extra: 3 };
  mainStaples.sort((a, b) => (catOrder[a.category] ?? 9) - (catOrder[b.category] ?? 9) || b.usableQty - a.usableQty);
  extraStaples.sort((a, b) => b.usableQty - a.usableQty);

  return {
    mainStaples,
    extraStaples,
    ownedMainCopies,
    ownedExtraCopies,
    totalOwnedCopies: ownedMainCopies + ownedExtraCopies
  };
}

/**
 * Classifica il frameType / type YGOPRODeck in 'extra' o 'main'.
 */
function classifyFrameTypeZone(frameType, typeStr) {
  const ft = String(frameType || '').toLowerCase();
  const tp = String(typeStr || '').toLowerCase();
  if (
    ft === 'fusion' ||
    ft === 'synchro' ||
    ft === 'xyz' ||
    ft === 'link' ||
    ft === 'fusion_pendulum' ||
    ft === 'synchro_pendulum' ||
    ft === 'xyz_pendulum'
  ) {
    return 'extra';
  }
  if (/fusion|synchro|xyz|link/i.test(tp) && !/spell|trap|token|skill/i.test(tp)) {
    return 'extra';
  }
  return 'main';
}

function extractYgoProDeckPriceEur(card) {
  const prices = Array.isArray(card?.card_prices) ? card.card_prices[0] : null;
  if (!prices) return 1.5;
  const cm = Number(prices.cardmarket_price);
  if (Number.isFinite(cm) && cm > 0) return Number(cm.toFixed(2));
  const tcg = Number(prices.tcgplayer_price);
  if (Number.isFinite(tcg) && tcg > 0) return Number((tcg * 0.92).toFixed(2));
  return 1.5;
}

function toCardMetadataRecord(ygoCard) {
  if (!ygoCard || !ygoCard.name) return null;
  const passcode = normalizePasscode(ygoCard.id);
  const frameType = String(ygoCard.frameType || '').toLowerCase() || '';
  const type = String(ygoCard.type || '').trim();
  const zone = classifyFrameTypeZone(frameType, type);
  return {
    passcode,
    canonicalName: String(ygoCard.name).trim(),
    archetype: ygoCard.archetype ? String(ygoCard.archetype).trim() : null,
    type,
    race: ygoCard.race ? String(ygoCard.race).trim() : '',
    attribute: ygoCard.attribute ? String(ygoCard.attribute).trim().toUpperCase() : '',
    frameType,
    zone,
    level: Number.isFinite(Number(ygoCard.level)) ? Number(ygoCard.level) : null,
    atk: Number.isFinite(Number(ygoCard.atk)) ? Number(ygoCard.atk) : null,
    def: Number.isFinite(Number(ygoCard.def)) ? Number(ygoCard.def) : null,
    estPriceEur: extractYgoProDeckPriceEur(ygoCard)
  };
}

async function fetchYgoProDeckJson(queryString, timeoutMs = YGOPRODECK_BATCH_TIMEOUT_MS) {
  if (typeof fetch !== 'function') return [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(`${YGOPRODECK_API_BASE}?${queryString}`, {
      signal: controller.signal,
      headers: { Accept: 'application/json' }
    });
    if (!resp.ok) return [];
    const json = await resp.json();
    return Array.isArray(json?.data) ? json.data : [];
  } catch (e) {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Classifica il tier del mazzo in 'meta' o 'rogue' (include Rogue, Past-Meta, Evergreen, Collector).
 */
function classifyDeckTier(tierStr) {
  const t = String(tierStr || '').toLowerCase();
  if (t.includes('rogue') || t.includes('past-meta') || t.includes('evergreen') || t.includes('collector') || t.includes('fun')) {
    return 'rogue';
  }
  if (t.includes('tier 1') || t.includes('tier 2') || t.includes('meta')) {
    return 'meta';
  }
  return 'rogue';
}

/**
 * Risolve una carta richiesta da una decklist contro l'inventario utente (aggregato per conceptId
 * o mappa piatta) in modo robusto rispetto a:
 *  - passcode (8 cifre zero-padded)
 *  - conceptId esplicito
 *  - lingua (IT vs EN tramite localizedNames e dizionario bilingue)
 *  - maiuscole/minuscole, accenti, punteggiatura
 *  - varianti di stampa/rarità (aggregate su conceptId in ownedByConceptId)
 */
function matchDeckCardToInventory(reqCard, conceptData, fallbackLowestPriceMap) {
  const cKey = normalizeCardName(reqCard?.canonicalName);
  const pc = normalizePasscode(reqCard?.passcode);
  const candidateKeys = getBilingualCandidateKeys(reqCard?.canonicalName);

  // 1. Struttura ricca prodotta da FourLevelCatalogStore.getConceptMapsForGapAnalysis()
  if (conceptData && conceptData.ownedByConceptId instanceof Map && conceptData.index) {
    const { byPasscode, byNormalizedCanonical, byNormalizedAlias } = conceptData.index;
    let conceptId = null;

    // 1a. Passcode canonico (8 cifre)
    if (pc && byPasscode && byPasscode.has(pc)) {
      conceptId = byPasscode.get(pc);
    }

    // 1b. ConceptId diretto se presente
    if (!conceptId && reqCard?.conceptId && conceptData.ownedByConceptId.has(reqCard.conceptId)) {
      conceptId = reqCard.conceptId;
    }

    // 1c. Match esatto su nome normalizzato o alias bilingue (EN <-> IT)
    if (!conceptId && candidateKeys.size > 0) {
      for (const k of candidateKeys) {
        if (byNormalizedCanonical && byNormalizedCanonical.has(k)) {
          conceptId = byNormalizedCanonical.get(k);
          break;
        }
        if (byNormalizedAlias && byNormalizedAlias.has(k)) {
          conceptId = byNormalizedAlias.get(k);
          break;
        }
      }
    }

    // 1d. Fallback su chiavi con diacritici/punteggiatura diversa nell'indice dello store
    if (!conceptId && candidateKeys.size > 0) {
      if (byNormalizedCanonical) {
        for (const [idxKey, cid] of byNormalizedCanonical.entries()) {
          if (candidateKeys.has(normalizeCardName(idxKey))) {
            conceptId = cid;
            break;
          }
        }
      }
      if (!conceptId && byNormalizedAlias) {
        for (const [idxKey, cid] of byNormalizedAlias.entries()) {
          if (candidateKeys.has(normalizeCardName(idxKey))) {
            conceptId = cid;
            break;
          }
        }
      }
    }

    const userQty = conceptId ? (conceptData.ownedByConceptId.get(conceptId) || 0) : 0;
    const priceMap = conceptData.lowestPriceByConceptId || fallbackLowestPriceMap;
    const marketPrice = conceptId && priceMap instanceof Map ? (priceMap.get(conceptId) || 0) : 0;
    return { conceptId, userQty, marketPrice };
  }

  // 2. Mappa piatta Map<nameOrPasscode, qty> (unit test o chiamate leggere)
  if (conceptData instanceof Map) {
    let matchedKey = null;
    if (pc && conceptData.has(pc)) {
      matchedKey = pc;
    } else if (cKey && conceptData.has(cKey)) {
      matchedKey = cKey;
    } else {
      for (const k of candidateKeys) {
        if (conceptData.has(k)) {
          matchedKey = k;
          break;
        }
      }
      if (!matchedKey && candidateKeys.size > 0) {
        for (const mapKey of conceptData.keys()) {
          const normMapKey = normalizeCardName(mapKey);
          const normMapPc = normalizePasscode(mapKey);
          if ((pc && normMapPc === pc) || candidateKeys.has(normMapKey)) {
            matchedKey = mapKey;
            break;
          }
        }
      }
    }

    const userQty = matchedKey !== null ? (conceptData.get(matchedKey) || 0) : 0;
    const marketPrice =
      matchedKey !== null && fallbackLowestPriceMap instanceof Map
        ? (fallbackLowestPriceMap.get(matchedKey) || fallbackLowestPriceMap.get(cKey) || 0)
        : 0;
    return { conceptId: matchedKey || cKey || null, userQty, marketPrice };
  }

  return { conceptId: null, userQty: 0, marketPrice: 0 };
}

class MetaDeckRepository {
  constructor(options = {}) {
    this.baseDir = options.baseDir || __dirname;
    this.ttlMs = Number(options.ttlMs) > 0 ? Number(options.ttlMs) : DEFAULT_TTL_MS;
    this.defaultMinOwnershipPct =
      options.defaultMinOwnershipPct !== undefined
        ? Number(options.defaultMinOwnershipPct)
        : DEFAULT_MIN_OWNERSHIP_PCT;
    this.remoteFetcher = typeof options.remoteFetcher === 'function' ? options.remoteFetcher : null;
    this.cardMetadataTtlMs =
      Number(options.cardMetadataTtlMs) > 0 ? Number(options.cardMetadataTtlMs) : CARD_METADATA_TTL_MS;
    this.cache = new Map(); // gameId -> { decks, updatedAt, source, loadedAtMs, refreshing }
    this.cardMetadataByPasscode = new Map(); // passcode8 -> { expiresAt, data }
    this.cardMetadataByName = new Map(); // normalizedName -> { expiresAt, data }
    this.archetypeCatalogCache = new Map(); // normalizedArchetype -> { expiresAt, archetypeName, cards }
    this.rankingCache = new Map(); // cacheKey -> { expiresAt, gameId, payload }
  }

  getSeedPath(gameId) {
    return path.join(this.baseDir, `meta_decks_${String(gameId || 'yugioh').toLowerCase()}.json`);
  }

  getKvKey(gameId) {
    return `meta_decks_cache_${String(gameId || 'yugioh').toLowerCase()}`;
  }

  readJsonSafe(filePath) {
    try {
      if (!fs.existsSync(filePath)) return null;
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      if (parsed && Array.isArray(parsed.decks)) {
        return parsed;
      }
    } catch (e) {}
    return null;
  }

  loadSeed(gameId) {
    const gId = String(gameId || 'yugioh').toLowerCase();
    const seed = this.readJsonSafe(this.getSeedPath(gId));

    if (seed) {
      return {
        decks: seed.decks,
        updatedAt: seed.updatedAt || new Date().toISOString(),
        source: 'local_seed',
        loadedAtMs: Date.now(),
        refreshing: false
      };
    }

    return {
      decks: [],
      updatedAt: null,
      source: 'empty',
      loadedAtMs: Date.now(),
      refreshing: false
    };
  }

  async hydrateFromDb(gameId = 'yugioh') {
    const gId = String(gameId || 'yugioh').toLowerCase();
    const seedEntry = this.loadSeed(gId);
    try {
      const dbCache = await dbClient.getKv(this.getKvKey(gId));
      if (dbCache && Array.isArray(dbCache.decks) && dbCache.decks.length > 0) {
        const dbTime = new Date(dbCache.updatedAt || 0).getTime();
        const seedTime = new Date(seedEntry.updatedAt || 0).getTime();
        if (!seedEntry.decks.length || dbTime >= seedTime) {
          const entry = {
            decks: dbCache.decks,
            updatedAt: dbCache.updatedAt || new Date().toISOString(),
            source: 'db_cache',
            loadedAtMs: Date.now(),
            refreshing: false
          };
          this.cache.set(gId, entry);
          return entry;
        }
      }
    } catch (e) {}

    this.cache.set(gId, seedEntry);
    return seedEntry;
  }

  /**
   * Avvia un refresh asincrono se è configurato un remoteFetcher, salvando la cache in memoria e su Turso app_kv.
   */
  triggerAsyncRefresh(gameId) {
    if (!this.remoteFetcher) return;
    const gId = String(gameId || 'yugioh').toLowerCase();
    const entry = this.cache.get(gId);
    if (!entry || entry.refreshing) return;

    entry.refreshing = true;
    Promise.resolve()
      .then(() => this.remoteFetcher(gId))
      .then(async (remoteData) => {
        if (remoteData && Array.isArray(remoteData.decks) && remoteData.decks.length > 0) {
          const updatedAt = remoteData.updatedAt || new Date().toISOString();
          const payload = {
            version: 1,
            gameId: gId,
            updatedAt,
            decks: remoteData.decks
          };
          try {
            await dbClient.setKv(this.getKvKey(gId), payload);
          } catch (e) {}
          this.cache.set(gId, {
            decks: remoteData.decks,
            updatedAt,
            source: 'remote_cache',
            loadedAtMs: Date.now(),
            refreshing: false
          });
        } else {
          entry.loadedAtMs = Date.now();
          entry.refreshing = false;
        }
      })
      .catch(() => {
        entry.loadedAtMs = Date.now();
        entry.refreshing = false;
      });
  }

  /**
   * Restituisce le decklist per il gameId richiesto (filtrabili per format e tier) con metadati di cache.
   * Per default include sia mazzi Meta sia Rogue / Evergreen / Past-Meta.
   */
  getDecks(gameId = 'yugioh', options = {}) {
    const gId = String(gameId || 'yugioh').toLowerCase();
    const {
      format = '',
      tier = 'all',
      includeRogue = true,
      forceReload = false
    } = options || {};

    let entry = this.cache.get(gId);
    if (!entry || forceReload) {
      entry = this.loadSeed(gId);
      this.cache.set(gId, entry);
    } else if (Date.now() - entry.loadedAtMs > this.ttlMs) {
      entry.loadedAtMs = Date.now();
      this.triggerAsyncRefresh(gId);
    }

    const normFormat = String(format || '').trim().toLowerCase();
    const normTier = String(tier || 'all').trim().toLowerCase();

    let filteredDecks = normFormat && normFormat !== 'all'
      ? entry.decks.filter((d) => String(d.format || '').trim().toLowerCase() === normFormat)
      : entry.decks;

    if (!includeRogue || normTier === 'meta') {
      filteredDecks = filteredDecks.filter((d) => classifyDeckTier(d.tier) === 'meta');
    } else if (normTier === 'rogue' || normTier === 'evergreen' || normTier === 'past-meta') {
      filteredDecks = filteredDecks.filter((d) => classifyDeckTier(d.tier) === 'rogue');
    }

    return {
      gameId: gId,
      decks: filteredDecks,
      decksAnalyzed: filteredDecks.length,
      updatedAt: entry.updatedAt,
      source: entry.source,
      defaultMinOwnershipPct: this.defaultMinOwnershipPct
    };
  }

  /**
   * Memorizza un record metadati carta nella cache in memoria (TTL 24h) indicizzato per passcode e nome/alias.
   */
  cacheCardMetadataRecord(record, ttlMs = this.cardMetadataTtlMs) {
    if (!record || !record.canonicalName) return;
    const expiresAt = Date.now() + ttlMs;
    if (record.passcode) {
      this.cardMetadataByPasscode.set(record.passcode, { expiresAt, data: record });
    }
    for (const k of getBilingualCandidateKeys(record.canonicalName)) {
      this.cardMetadataByName.set(k, { expiresAt, data: record });
    }
  }

  /**
   * Lookup sincrono O(1) nella cache metadati 24h (zero I/O, ideale per hook leggeri).
   * Ritorna `undefined` se non in cache/scaduto, `null` se negative-cached, oppure il record metadati.
   */
  getCachedCardMetadata(cardLike) {
    if (!cardLike) return undefined;
    const now = Date.now();
    const pc = typeof cardLike === 'string'
      ? normalizePasscode(cardLike)
      : normalizePasscode(cardLike.passcode);
    if (pc && this.cardMetadataByPasscode.has(pc)) {
      const entry = this.cardMetadataByPasscode.get(pc);
      if (entry.expiresAt > now) return entry.data;
      this.cardMetadataByPasscode.delete(pc);
    }

    const names = typeof cardLike === 'string'
      ? [cardLike]
      : [
          cardLike.canonicalName,
          cardLike.englishName,
          cardLike.name,
          ...Object.values(cardLike.localizedNames || {})
        ];

    for (const n of names) {
      if (!n) continue;
      for (const k of getBilingualCandidateKeys(n)) {
        if (this.cardMetadataByName.has(k)) {
          const entry = this.cardMetadataByName.get(k);
          if (entry.expiresAt > now) return entry.data;
          this.cardMetadataByName.delete(k);
        }
      }
    }
    return undefined;
  }

  /**
   * Risolve e memorizza in cache (TTL 24h) i metadati (archetype, type, race, attribute, frameType/zone, estPriceEur)
   * delle carte dell'inventario interrogando YGOPRODeck (`cardinfo.php`) in batch SOLO per ID/nomi non ancora in cache.
   */
  async resolveCardsMetadataBatch(cards = [], options = {}) {
    const resultMap = new Map();
    if (!Array.isArray(cards) || cards.length === 0) return resultMap;

    const disableRemote = options.disableRemote === true || typeof fetch !== 'function';
    const missingByPasscode = new Map(); // passcode8 -> rawNumericId
    const missingByName = new Map(); // normalizedEnName -> canonicalEnName
    const inputEntries = [];

    for (const card of cards) {
      if (!card) continue;
      const pc = normalizePasscode(card.passcode);
      const rawName = String(card.canonicalName || card.englishName || card.name || '').trim();
      const canonicalEn = resolveCanonicalEnglishName(rawName);
      const normName = normalizeCardName(canonicalEn);
      const inputKey = card.conceptId || (pc ? `pc:${pc}` : `nm:${normName}`);
      if (!inputKey) continue;

      const cached = this.getCachedCardMetadata({
        passcode: pc,
        canonicalName: canonicalEn,
        name: rawName,
        localizedNames: card.localizedNames
      });

      if (cached !== undefined) {
        if (cached) resultMap.set(inputKey, cached);
        continue;
      }

      inputEntries.push({ inputKey, pc, canonicalEn, normName, card });
      if (pc && Number(pc) > 0) {
        missingByPasscode.set(pc, String(Number(pc)));
      } else if (canonicalEn) {
        missingByName.set(normName, canonicalEn);
      }
    }

    if (!disableRemote && (missingByPasscode.size > 0 || missingByName.size > 0)) {
      const now = Date.now();
      const fetchedPasscodes = new Set();
      const fetchedNames = new Set();

      // 1. Batch per Passcode / ID (chunk da 50)
      const pcEntries = Array.from(missingByPasscode.entries());
      for (let i = 0; i < pcEntries.length; i += 50) {
        const chunk = pcEntries.slice(i, i + 50);
        const idsParam = chunk.map(([, numId]) => numId).join(',');
        const data = await fetchYgoProDeckJson(`id=${encodeURIComponent(idsParam)}`);
        for (const ygoCard of data) {
          const rec = toCardMetadataRecord(ygoCard);
          if (!rec) continue;
          this.cacheCardMetadataRecord(rec);
          if (rec.passcode) fetchedPasscodes.add(rec.passcode);
          fetchedNames.add(normalizeCardName(rec.canonicalName));
        }
        // Negative cache per eventuali passcode non trovati (TTL 1h)
        for (const [pc] of chunk) {
          if (!fetchedPasscodes.has(pc)) {
            this.cardMetadataByPasscode.set(pc, {
              expiresAt: now + CARD_METADATA_MISS_TTL_MS,
              data: null
            });
          }
        }
      }

      // 2. Batch per Nome esatto EN (chunk da 20, pipe-separated)
      const nameEntries = Array.from(missingByName.entries()).filter(
        ([normName]) => !this.cardMetadataByName.has(normName)
      );
      for (let i = 0; i < nameEntries.length; i += 20) {
        const chunk = nameEntries.slice(i, i + 20);
        const namesParam = chunk.map(([, enName]) => enName).join('|');
        const data = await fetchYgoProDeckJson(`name=${encodeURIComponent(namesParam)}`);
        for (const ygoCard of data) {
          const rec = toCardMetadataRecord(ygoCard);
          if (!rec) continue;
          this.cacheCardMetadataRecord(rec);
          fetchedNames.add(normalizeCardName(rec.canonicalName));
        }
        for (const [normName] of chunk) {
          if (!fetchedNames.has(normName) && !this.cardMetadataByName.has(normName)) {
            this.cardMetadataByName.set(normName, {
              expiresAt: now + CARD_METADATA_MISS_TTL_MS,
              data: null
            });
          }
        }
      }
    }

    // Popola resultMap per gli input risolti dal batch (o fallback locale se offline)
    for (const item of inputEntries) {
      const resolved = this.getCachedCardMetadata({
        passcode: item.pc,
        canonicalName: item.canonicalEn,
        name: item.card.name,
        localizedNames: item.card.localizedNames
      });
      if (resolved) {
        resultMap.set(item.inputKey, resolved);
      } else if (item.card.archetype || item.card.cardType) {
        resultMap.set(item.inputKey, {
          passcode: item.pc,
          canonicalName: item.canonicalEn || item.card.canonicalName || item.card.name || '',
          archetype: item.card.archetype ? String(item.card.archetype).trim() : null,
          type: String(item.card.cardType || ''),
          race: String(item.card.race || ''),
          attribute: String(item.card.attribute || '').toUpperCase(),
          frameType: '',
          zone: classifyFrameTypeZone('', item.card.cardType),
          estPriceEur: Number(item.card.marketPrice) || 1.5
        });
      }
    }

    return resultMap;
  }

  /**
   * Recupera e memorizza in cache (TTL 24h) tutte le carte di un archetipo da YGOPRODeck.
   * Se `queryOrArchetype` non matcha direttamente `?archetype=`, prova `?fname=` per risolvere
   * l'archetipo della carta cercata e poi scarica l'intero catalogo di quell'archetipo.
   */
  async fetchArchetypeCatalog(queryOrArchetype, options = {}) {
    const raw = String(queryOrArchetype || '').trim();
    if (!raw) return { archetypeName: '', cards: [] };

    const canonicalQuery = resolveCanonicalEnglishName(raw);
    const normKey = normalizeCardName(canonicalQuery || raw);
    const now = Date.now();

    const cached = this.archetypeCatalogCache.get(normKey);
    if (cached && cached.expiresAt > now) {
      return { archetypeName: cached.archetypeName, cards: cached.cards };
    }

    if (options.disableRemote === true || typeof fetch !== 'function') {
      return { archetypeName: '', cards: [] };
    }

    // 1. Tentativo diretto per ?archetype=
    let rawCards = await fetchYgoProDeckJson(`archetype=${encodeURIComponent(canonicalQuery)}`);
    let resolvedArchetype = rawCards.length > 0 ? (rawCards[0].archetype || canonicalQuery) : '';

    // 2. Se vuoto e raw !== canonicalQuery, prova con raw originale
    if (rawCards.length === 0 && raw !== canonicalQuery) {
      rawCards = await fetchYgoProDeckJson(`archetype=${encodeURIComponent(raw)}`);
      if (rawCards.length > 0) {
        resolvedArchetype = rawCards[0].archetype || raw;
      }
    }

    // 3. Fallback: risolvi via ?fname= (es. utente cerca il nome di una carta o nome parziale archetipo)
    if (rawCards.length === 0) {
      const foundByFname = await fetchYgoProDeckJson(`fname=${encodeURIComponent(canonicalQuery)}&num=25&offset=0`);
      if (foundByFname.length > 0) {
        // Preferisci la carta che matcha esattamente il nome o la prima che dichiara un archetype
        const exactMatch =
          foundByFname.find((c) => normalizeCardName(c.name) === normKey) ||
          foundByFname.find((c) => Boolean(c.archetype)) ||
          foundByFname[0];

        if (exactMatch && exactMatch.archetype) {
          resolvedArchetype = String(exactMatch.archetype).trim();
          const archNorm = normalizeCardName(resolvedArchetype);
          const cachedArch = this.archetypeCatalogCache.get(archNorm);
          if (cachedArch && cachedArch.expiresAt > now) {
            this.archetypeCatalogCache.set(normKey, cachedArch);
            return { archetypeName: cachedArch.archetypeName, cards: cachedArch.cards };
          }
          rawCards = await fetchYgoProDeckJson(`archetype=${encodeURIComponent(resolvedArchetype)}`);
        } else {
          // Nessun campo archetype esplicito: usa le carte trovate con fname
          resolvedArchetype = canonicalQuery;
          rawCards = foundByFname;
        }
      }
    }

    const records = [];
    for (const ygoCard of rawCards) {
      const rec = toCardMetadataRecord(ygoCard);
      if (!rec) continue;
      // Escludi Token e Skill Card non giocabili nel formato standard
      if (/token|skill/i.test(rec.type) || rec.frameType === 'token' || rec.frameType === 'skill') continue;
      this.cacheCardMetadataRecord(rec);
      records.push(rec);
    }

    const entry = {
      expiresAt: now + (records.length > 0 ? this.cardMetadataTtlMs : CARD_METADATA_MISS_TTL_MS),
      archetypeName: resolvedArchetype || canonicalQuery,
      cards: records
    };
    this.archetypeCatalogCache.set(normKey, entry);
    if (resolvedArchetype) {
      this.archetypeCatalogCache.set(normalizeCardName(resolvedArchetype), entry);
    }
    return { archetypeName: entry.archetypeName, cards: entry.cards };
  }

  getCachedRanking(cacheKey) {
    const entry = this.rankingCache.get(cacheKey);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.rankingCache.delete(cacheKey);
      return null;
    }
    return entry.payload;
  }

  setCachedRanking(cacheKey, gameId, payload, ttlMs = RANKING_CACHE_TTL_MS) {
    if (this.rankingCache.size >= 100) {
      const oldestKey = this.rankingCache.keys().next().value;
      if (oldestKey) this.rankingCache.delete(oldestKey);
    }
    this.rankingCache.set(cacheKey, {
      expiresAt: Date.now() + ttlMs,
      gameId: String(gameId || 'yugioh').toLowerCase(),
      payload
    });
  }

  invalidateRankingCache(gameId = null) {
    if (!gameId) {
      this.rankingCache.clear();
      return;
    }
    const target = String(gameId).toLowerCase();
    for (const [key, entry] of this.rankingCache.entries()) {
      if (entry.gameId === target) {
        this.rankingCache.delete(key);
      }
    }
  }
}

const defaultRepository = new MetaDeckRepository();

module.exports = {
  DEFAULT_MIN_OWNERSHIP_PCT,
  CARD_METADATA_TTL_MS,
  BILINGUAL_CARD_ALIASES,
  GENERIC_STAPLES,
  normalizeCardName,
  normalizePasscode,
  getBilingualCandidateKeys,
  resolveCanonicalEnglishName,
  classifyDeckTier,
  classifyGenericStaple,
  classifyFrameTypeZone,
  getOwnedGenericStaples,
  matchDeckCardToInventory,
  MetaDeckRepository,
  defaultRepository,
  hydrateFromDb: (gameId) => defaultRepository.hydrateFromDb(gameId),
  getDecks: (gameId, options) => defaultRepository.getDecks(gameId, options),
  getCachedCardMetadata: (cardLike) => defaultRepository.getCachedCardMetadata(cardLike),
  resolveCardsMetadataBatch: (cards, options) => defaultRepository.resolveCardsMetadataBatch(cards, options),
  fetchArchetypeCatalog: (query, options) => defaultRepository.fetchArchetypeCatalog(query, options),
  getCachedRanking: (cacheKey) => defaultRepository.getCachedRanking(cacheKey),
  setCachedRanking: (cacheKey, gameId, payload, ttlMs) => defaultRepository.setCachedRanking(cacheKey, gameId, payload, ttlMs),
  invalidateRankingCache: (gameId) => defaultRepository.invalidateRankingCache(gameId)
};
