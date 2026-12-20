/**
 * ARCHITETTURA MULTI-TCG: NUCLEO CONDIVISO + COMPARTIMENTI STAGNI
 * Aggiornato con SPECIFICA TECNICA: PIPELINE DI RICONOSCIMENTO ADATTIVA
 * - fixedAnchors: zone stabili per identificare il CardConcept (escludendo il box testo/effetto nel fast-path!)
 * - multiRoi: micro-zone ordinate per priorità per campi mobili tra ere/layout (es. Standard vs Pendulum, Pre/Post-2014, Modern vs Classic footer)
 * - regexPatterns: espressioni regolari ufficiali per validazione deterministica dei codici estratti
 */

const YGO_RARITY_VISUAL_HINTS = {
  'Common': 'Nessun effetto foil; titolo stampato standard.',
  'Rare': 'Illustrazione non foil; solo il titolo ha lettering argentato.',
  'Super Rare': 'Illustrazione olografica liscia; titolo non metallizzato.',
  'Ultra Rare': 'Illustrazione olografica liscia + titolo in ORO.',
  'Secret Rare': 'Foil a righe diagonali brillanti + titolo argento arcobaleno.',
  'Prismatic Secret Rare': 'Foil a griglia prismatica orizzontale/verticale + titolo argento.',
  'Ultimate Rare': 'Rilievo goffrato tattile 3D su stelle, attributo e bordi illustrazione.',
  'Ghost Rare': 'Artwork olografico argentato/bianco 3D effetto specchio.',
  'Starlight Rare': 'Glitter olografico orizzontale su tutta la carta + bordi brillanti.',
  'Quarter Century Secret Rare': 'Filigrana "25th" impressa nel box testo + glitter incrociato + titolo oro.',
  'Collector\'s Rare': 'Bordi e artwork con texture a raggiera zigrinata (etched foil).'
};

function getYgoVisualCue(rarity, edition) {
  const rKey = Object.keys(YGO_RARITY_VISUAL_HINTS).find(
    (k) => k.toLowerCase() === String(rarity || '').toLowerCase()
  );
  const rarCue = rKey
    ? YGO_RARITY_VISUAL_HINTS[rKey]
    : `Finitura "${rarity || 'Standard'}"`;
  const edCue = String(edition || '').includes('1') ? '1ª Edizione' : 'Unlimited';
  return `${rarCue} • ${edCue}`;
}

/**
 * A) YU-GI-OH! (Proporzione 59:86)
 */
const YugiohCompartment = {
  gameId: 'yugioh',
  displayName: 'Yu-Gi-Oh!',
  shortCode: 'YGO',
  accentColor: '#F59E0B',
  aspectRatioTuple: [59, 86],
  cardAspectRatio: 59 / 86,

  featureFlags: {
    scanner: true,
    catalog: true,
    expansionTracker: true,
    binderView: true,
    prices: true,
    advancedSearch: true,
    metaSynergy: true,
    deckGapAnalysis: true
  },

  // IRoiProfile Adattivo (Coordinate normalizzate [x, y, w, h] su carta rettificata 590x860)
  roiProfile: {
    aspectRatio: [59, 86],
    softGuideHint: 'Inquadra interamente la carta (qualsiasi distanza/inclinazione)',
    excludeEffectBoxFastPath: true,
    fixedAnchors: {
      name: [0.07, 0.05, 0.74, 0.08],
      attribute: [0.82, 0.05, 0.12, 0.08],
      artwork: [0.11, 0.18, 0.78, 0.50],
      passcode: [0.06, 0.93, 0.26, 0.04] // Codice univoco a 8 cifre (indipendente dalla lingua!)
    },
    multiRoi: {
      setCode: [
        { id: 'standard', label: 'Sotto artwork a destra (Standard)', box: [0.66, 0.69, 0.26, 0.05] },
        { id: 'pendulum', label: 'Basso a sinistra sopra ATK/DEF (Pendulum)', box: [0.08, 0.89, 0.28, 0.04] }
      ],
      edition: [
        { id: 'pre2014', label: 'Sotto artwork a sinistra (Pre-2014)', box: [0.08, 0.69, 0.28, 0.05] },
        { id: 'post2014', label: 'Margine inferiore sinistro (Post-2014)', box: [0.06, 0.94, 0.30, 0.04] }
      ]
    },
    regexPatterns: {
      setCode: '\\b([A-Z0-9]{2,5})-(IT|EN|DE|FR|SP|PT|JP|AE|KR|[IEGFS])([A-Z]?\\d{2,3})\\b',
      passcode: '\\b(\\d{8})\\b',
      edition: '\\b(1[ªa°]?\\s*ed(izione|\\.)?|1st\\s*edition|limited\\s*edition|edizione\\s*limitata)\\b'
    },
    physicalFinishes: [
      'Common',
      'Rare',
      'Super Rare',
      'Ultra Rare',
      'Secret Rare',
      'Ultimate Rare',
      'Ghost Rare',
      'Collector\'s Rare',
      'Starlight Rare',
      'Quarter Century Secret Rare'
    ],
    matchThreshold: 0.82
  },

  expansionPolicy: {
    playsetLimit: 3,
    defaultBinderGrid: '3x3',
    isSecretSlot: (slotOrVariant) => {
      const rar = String(slotOrVariant.rarity || '').toLowerCase();
      return (
        rar.includes('ghost') ||
        rar.includes('starlight') ||
        rar.includes('quarter century') ||
        rar.includes('collector') ||
        Boolean(slotOrVariant.isSecret)
      );
    },
    parseSetCode: (rawCode) => {
      const upper = String(rawCode || '').toUpperCase().trim();
      const m = upper.match(/^([A-Z0-9]{2,6})-(IT|EN|DE|FR|SP|PT|JP|AE|KR|[IEGFS])([A-Z]?\d{2,4})$/);
      if (m) {
        const langMap = {
          IT: 'it', I: 'it',
          EN: 'en', E: 'en', AE: 'en',
          DE: 'de', G: 'de',
          FR: 'fr', F: 'fr',
          SP: 'es', S: 'es',
          PT: 'pt', P: 'pt',
          JP: 'ja', KR: 'ko'
        };
        return {
          setCode: m[1],
          languageIso: langMap[m[2]] || 'it',
          collectorNumber: m[3]
        };
      }
      const fallback = upper.split('-');
      return {
        setCode: fallback[0] || 'SET',
        languageIso: null,
        collectorNumber: fallback[1] || '001'
      };
    }
  },

  deckValidator: { mainMin: 40, mainMax: 60, extraMax: 15, sideMax: 15, maxCopiesPerConcept: 3 },
  searchSchema: {
    attributes: ['DARK', 'LIGHT', 'EARTH', 'WATER', 'FIRE', 'WIND', 'DIVINE'],
    cardCategories: ['Effect Monster', 'Synchro Monster', 'Fusion Monster', 'XYZ Monster', 'Pendulum Monster', 'Link Monster', 'Spell Card', 'Trap Card']
  },
  describeVariantVisualCues: (variant) => getYgoVisualCue(variant.rarity, variant.edition)
};

/**
 * B) MAGIC: THE GATHERING (Proporzione 63:88)
 */
const MtgCompartment = {
  gameId: 'mtg',
  displayName: 'Magic: The Gathering',
  shortCode: 'MTG',
  accentColor: '#F97316',
  aspectRatioTuple: [63, 88],
  cardAspectRatio: 63 / 88,

  featureFlags: {
    scanner: true,
    catalog: true,
    expansionTracker: true,
    binderView: true,
    prices: true,
    advancedSearch: true,
    metaSynergy: true,
    deckGapAnalysis: true
  },

  roiProfile: {
    aspectRatio: [63, 88],
    softGuideHint: 'Inquadra interamente la carta (rilevamento automatico era M15+ / Classica)',
    excludeEffectBoxFastPath: true,
    fixedAnchors: {
      name: [0.07, 0.05, 0.66, 0.06],
      artwork: [0.08, 0.12, 0.84, 0.42]
    },
    multiRoi: {
      footer: [
        { id: 'modern_left', label: 'Footer M15+ sinistro (Codice 3 lettere • Lingua • Num)', box: [0.05, 0.91, 0.42, 0.06] },
        { id: 'mid_center', label: 'Footer 1998-2014 centrale/destro (Frazione X/Y)', box: [0.35, 0.91, 0.55, 0.06] }
      ]
    },
    regexPatterns: {
      setAndLang: '\\b([A-Z0-9]{3})\\s*[•·\\-]?\\s*(EN|IT|FR|DE|ES|PT|JP)\\b',
      collectorFraction: '\\b(\\d{1,4})(?:\\/(\\d{1,4}))?\\b'
    },
    physicalFinishes: ['Normale (Non-Foil)', 'Foil', 'Etched Foil', 'Surge / Halo Foil'],
    matchThreshold: 0.82
  },

  expansionPolicy: {
    playsetLimit: 4,
    defaultBinderGrid: '3x3',
    isSecretSlot: (s) => Number(String(s.collectorNumber || '').replace(/\D/g, '')) > Number(s.baseSetSize || 999),
    parseSetCode: (rawCode) => {
      const upper = String(rawCode || '').toUpperCase().trim();
      if (!upper) return { setCode: '', languageIso: null, collectorNumber: '' };
      const parts = upper.split(/[-\s•·]+/).filter(Boolean);
      const langSet = new Set(['IT', 'EN', 'FR', 'DE', 'ES', 'PT', 'JP', 'JA', 'KO']);
      if (parts.length >= 3 && langSet.has(parts[1])) {
        const langMap = { IT: 'it', EN: 'en', FR: 'fr', DE: 'de', ES: 'es', PT: 'pt', JP: 'ja', JA: 'ja', KO: 'ko' };
        return {
          setCode: parts[0],
          languageIso: langMap[parts[1]] || null,
          collectorNumber: parts[2]
        };
      }
      if (parts.length >= 2) {
        return { setCode: parts[0], languageIso: null, collectorNumber: parts[1] };
      }
      if (/^\d+[A-Z]?$/.test(parts[0]) || parts[0].includes('/')) {
        return { setCode: '', languageIso: null, collectorNumber: parts[0] };
      }
      return { setCode: parts[0] || '', languageIso: null, collectorNumber: '' };
    }
  },
  deckValidator: { mainMin: 60, mainMax: 100, extraMax: 0, sideMax: 15, maxCopiesPerConcept: 4 },
  searchSchema: {
    attributes: ['W', 'U', 'B', 'R', 'G', 'Colorless', 'Multicolor'],
    cardCategories: ['Creature', 'Instant', 'Sorcery', 'Enchantment', 'Artifact', 'Planeswalker', 'Land']
  },
  describeVariantVisualCues: (v) =>
    `${String(v.finish || v.rarity).includes('Foil') ? 'Stella ★ nel footer + finitura olografica' : 'Punto ● nel footer (Normale Non-Foil)'}`
};

/**
 * C) POKÉMON TCG (Proporzione 63:88)
 */
const PokemonCompartment = {
  gameId: 'pokemon',
  displayName: 'Pokémon TCG',
  shortCode: 'PKM',
  accentColor: '#FACC15',
  aspectRatioTuple: [63, 88],
  cardAspectRatio: 63 / 88,

  featureFlags: {
    scanner: true,
    catalog: true,
    expansionTracker: true,
    binderView: true,
    prices: true,
    advancedSearch: true,
    metaSynergy: false,
    deckGapAnalysis: false
  },

  roiProfile: {
    aspectRatio: [63, 88],
    softGuideHint: 'Inquadra interamente la carta (legge Nome + PS + Footer SV / Classico)',
    excludeEffectBoxFastPath: true,
    fixedAnchors: {
      name: [0.16, 0.05, 0.54, 0.06],
      hp: [0.72, 0.05, 0.21, 0.06],
      artwork: [0.08, 0.13, 0.84, 0.39]
    },
    multiRoi: {
      footer: [
        { id: 'modern_left', label: 'Footer moderno sinistro (SV+ / Sole & Luna+)', box: [0.05, 0.91, 0.42, 0.06] },
        { id: 'classic_right', label: 'Footer classico destro (1999 - Era XY)', box: [0.64, 0.91, 0.31, 0.06] }
      ]
    },
    regexPatterns: {
      modernSetLang: '\\b([A-Z]{2,4})\\s+(IT|EN|FR|DE|ES|JP)\\b',
      fraction: '\\b([A-Z]{0,2}\\d{1,3})\\/([A-Z]{0,2}\\d{1,3})\\b',
      promo: '\\b(SVP|SWSH|SM|XY|BW)\\s*(\\d{2,3})\\b'
    },
    physicalFinishes: ['Normale', 'Holo (Illustrazione)', 'Reverse Holo', 'Full Art / Illustration Rare'],
    matchThreshold: 0.82
  },

  expansionPolicy: {
    playsetLimit: 4,
    defaultBinderGrid: '3x3',
    isSecretSlot: (s) => {
      const m = String(s.collectorNumber || '').match(/^(\d+)\/(\d+)$/);
      return m ? Number(m[1]) > Number(m[2]) : /secret|illustration|hyper|gold/i.test(s.rarity || '');
    },
    parseSetCode: (rawCode) => {
      const upper = String(rawCode || '').toUpperCase().trim();
      if (!upper) return { setCode: '', languageIso: null, collectorNumber: '' };
      if (/^[A-Z]{0,4}\d{1,4}\/[A-Z]{0,4}\d{1,4}$/.test(upper)) {
        return { setCode: '', languageIso: null, collectorNumber: upper };
      }
      const parts = upper.split(/[\s-]+/).filter(Boolean);
      const langSet = new Set(['IT', 'EN', 'FR', 'DE', 'ES', 'PT', 'JP', 'JA', 'KO']);
      if (parts.length >= 3 && langSet.has(parts[1])) {
        const langMap = { IT: 'it', EN: 'en', FR: 'fr', DE: 'de', ES: 'es', PT: 'pt', JP: 'ja', JA: 'ja', KO: 'ko' };
        return {
          setCode: parts[0],
          languageIso: langMap[parts[1]] || null,
          collectorNumber: parts.slice(2).join('-')
        };
      }
      if (parts.length >= 2) {
        return { setCode: parts[0], languageIso: null, collectorNumber: parts.slice(1).join('-') };
      }
      if (/^\d+[A-Z]?$/.test(parts[0]) || parts[0].includes('/')) {
        return { setCode: '', languageIso: null, collectorNumber: parts[0] };
      }
      return { setCode: parts[0] || '', languageIso: null, collectorNumber: '' };
    }
  },
  deckValidator: { mainMin: 60, mainMax: 60, extraMax: 0, sideMax: 0, maxCopiesPerConcept: 4 },
  searchSchema: {
    attributes: ['Fire', 'Water', 'Grass', 'Lightning', 'Psychic', 'Fighting', 'Darkness', 'Metal', 'Dragon', 'Colorless'],
    cardCategories: ['Pokémon', 'Trainer', 'Energy']
  },
  describeVariantVisualCues: (v) =>
    `${v.finish || v.rarity}: verifica se la foil è sull'illustrazione (Holo) o sul box mosse (Reverse Holo).`
};

/**
 * D) RIFTBOUND (Compartimento TCG Emergente con Feature Flag)
 */
const RiftboundCompartment = {
  gameId: 'riftbound',
  displayName: 'Riftbound',
  shortCode: 'RFT',
  accentColor: '#38BDF8',
  aspectRatioTuple: [63, 88],
  cardAspectRatio: 63 / 88,
  featureFlags: {
    scanner: true,
    catalog: true,
    expansionTracker: true,
    binderView: true,
    prices: false,
    advancedSearch: true,
    metaSynergy: true,
    deckGapAnalysis: true
  },
  roiProfile: {
    aspectRatio: [63, 88],
    softGuideHint: 'Scanner in rilascio progressivo',
    excludeEffectBoxFastPath: true,
    fixedAnchors: { name: [0.10, 0.05, 0.75, 0.07] },
    multiRoi: {},
    regexPatterns: {},
    physicalFinishes: ['Normale', 'Foil'],
    matchThreshold: 0.85
  },
  expansionPolicy: {
    playsetLimit: 3,
    defaultBinderGrid: '3x3',
    allowedRarities: ['Common', 'Uncommon', 'Rare', 'Epic', 'Alternate Art', 'Overnumbered', 'Showcase'],
    isSecretSlot: (s) => Boolean(s.isSecret),
    parseSetCode: (rawCode) => {
      const parts = String(rawCode || '').toUpperCase().trim().split('-');
      return { setCode: parts[0] || 'RFT1', languageIso: null, collectorNumber: parts[1] || '001' };
    }
  },
  deckValidator: { mainMin: 40, mainMax: 50, extraMax: 0, sideMax: 10, maxCopiesPerConcept: 3 },
  searchSchema: {
    attributes: ['Fury', 'Calm', 'Mind', 'Body', 'Chaos', 'Order'],
    cardCategories: ['Champion', 'Unit', 'Spell', 'Gear', 'Legend']
  },
  describeVariantVisualCues: (v) => `Variante ${v.rarity || 'Standard'} (${v.finish || 'Normale'})`
};

class TcgWorkspaceRegistry {
  constructor() {
    this.modules = new Map();
  }

  register(moduleImpl) {
    if (!moduleImpl || !moduleImpl.gameId) {
      throw new Error('Modulo TCG non conforme al contratto ITcgModule');
    }
    this.modules.set(moduleImpl.gameId, moduleImpl);
  }

  getModule(gameId) {
    const raw = String(gameId || '').trim().toLowerCase();
    const normalized =
      raw === 'ygo'
        ? 'yugioh'
        : raw === 'magic'
          ? 'mtg'
          : raw === 'pkm' || raw === 'ptcg'
            ? 'pokemon'
            : raw === 'rb' || raw === 'rft'
              ? 'riftbound'
              : raw;
    return this.modules.get(normalized) || this.modules.get('yugioh');
  }

  listWorkspaces() {
    return Array.from(this.modules.values()).map((m) => ({
      gameId: m.gameId,
      displayName: m.displayName,
      shortCode: m.shortCode,
      accentColor: m.accentColor,
      aspectRatioTuple: m.aspectRatioTuple,
      cardAspectRatio: m.cardAspectRatio,
      featureFlags: m.featureFlags,
      roiProfile: m.roiProfile,
      playsetLimit: m.expansionPolicy.playsetLimit,
      searchSchema: m.searchSchema
    }));
  }
}

const registry = new TcgWorkspaceRegistry();
registry.register(YugiohCompartment);
registry.register(MtgCompartment);
registry.register(PokemonCompartment);
registry.register(RiftboundCompartment);

module.exports = {
  registry,
  TcgWorkspaceRegistry
};
