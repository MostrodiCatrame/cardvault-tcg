/**
 * SEZIONE 3 & SEZIONE 5 — MODELLO DATI A 4 LIVELLI + RICONCILIAZIONE MARKETPLACE + TRACKER ESPANSIONI
 * Gerarchia:
 *   1. CardConcept       (carta astratta di gioco: testo, stats, legalità)
 *   2. ExpansionSlot     (slot numerato nel set: set_id, collector_number, is_secret)
 *   3. CardVariant       (esemplare fisico: slot_id, rarity, finish, edition + externalIds marketplace)
 *   4. UserInventory     (possesso reale: variant_id, language, quantity, roi_signature)
 *   + UserExpansionProgress (tabella materializzata aggiornata in modo incrementale)
 */

const https = require('https');
const { registry } = require('./contracts_and_registry');
const { normalizeConceptKey, normalizePasscode } = require('./meta_synergy_engine');
const dbClient = require('../db/client');

const PRICE_TTL_MS = 12 * 60 * 60 * 1000; // 12h TTL cache per riconciliazione asincrona prezzi

function normalizeCanonicalGameId(rawGame) {
  const g = String(rawGame || 'yugioh').trim().toLowerCase();
  if (g === 'magic' || g === 'mtg') return 'mtg';
  if (g === 'pokemon' || g === 'pkm' || g === 'ptcg') return 'pokemon';
  if (g === 'riftbound' || g === 'rft') return 'riftbound';
  if (g === 'ygo' || g === 'yugioh') return 'yugioh';
  return 'yugioh';
}

function slugify(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'unknown';
}

const RIFTBOUND_FOIL_ONLY_RARITIES = new Set([
  'rare',
  'epic',
  'alternate art',
  'overnumbered',
  'showcase',
  'signed'
]);

function isRiftboundFoilOnlyRarity(rarity) {
  const r = String(rarity || '').trim().toLowerCase().replace(/[_-]+/g, ' ');
  return RIFTBOUND_FOIL_ONLY_RARITIES.has(r);
}

function normalizeCanonicalFinish(val, gameId = '', rarity = '') {
  const g = normalizeCanonicalGameId(gameId);
  if (g === 'riftbound' && isRiftboundFoilOnlyRarity(rarity)) {
    return 'Foil';
  }
  const s = String(val || '').trim().toLowerCase();
  if (!s) return '';
  if (s === 'foil') return 'Foil';
  if (s === 'etched' || s === 'etched foil' || s === 'foil_etched') return 'Etched Foil';
  if (s === 'normal' || s === 'normale') return 'Normale';
  if (s === 'nonfoil' || s === 'non-foil') {
    return g === 'riftbound' ? 'Normale' : 'Non-Foil';
  }
  if (g === 'riftbound' && s === 'standard') return 'Normale';
  return String(val).trim();
}

function normalizeCanonicalLanguage(val, gameId = '') {
  const raw = String(val || '').trim();
  const g = normalizeCanonicalGameId(gameId);
  if (!raw) {
    return g === 'riftbound' ? 'Inglese (EN)' : 'Italiano (ITA)';
  }
  const s = raw.toLowerCase();
  if (
    s === 'en' ||
    s === 'eng' ||
    s === 'english' ||
    s === 'inglese' ||
    s === 'inglese (en)' ||
    s === 'inglese (eng)'
  ) {
    return 'Inglese (EN)';
  }
  if (
    s === 'it' ||
    s === 'ita' ||
    s === 'italian' ||
    s === 'italiano' ||
    s === 'italiano (ita)' ||
    s === 'italiano (it)'
  ) {
    return 'Italiano (ITA)';
  }
  if (s === 'jp' || s === 'ja' || s === 'jpn' || s === 'japanese' || s === 'giapponese' || s === 'giapponese (jp)') {
    return 'Giapponese (JP)';
  }
  if (s === 'fr' || s === 'fra' || s === 'french' || s === 'francese' || s === 'francese (fr)') {
    return 'Francese (FR)';
  }
  if (s === 'de' || s === 'ger' || s === 'deu' || s === 'german' || s === 'tedesco' || s === 'tedesco (de)') {
    return 'Tedesco (DE)';
  }
  if (s === 'es' || s === 'spa' || s === 'spanish' || s === 'spagnolo' || s === 'spagnolo (es)') {
    return 'Spagnolo (ES)';
  }
  if (s === 'pt' || s === 'por' || s === 'portuguese' || s === 'portoghese' || s === 'portoghese (pt)') {
    return 'Portoghese (PT)';
  }
  return raw;
}

function buildCanonicalVariantId({ gameId, slotId, rarity = 'Rare', edition = '1st Edition', finish = '', artVariant = 'standard' }) {
  const g = normalizeCanonicalGameId(gameId);
  const normFinish = normalizeCanonicalFinish(finish, g, rarity)
    || (g === 'riftbound' ? 'Normale' : inferFinishFromRarity(rarity));
  const rawArt = String(artVariant || '').trim().toLowerCase();
  const normArt = (g === 'mtg' || g === 'riftbound')
    ? (rawArt && rawArt !== 'normal' ? rawArt : 'standard')
    : (rawArt === 'extended' ? 'extended' : 'standard');
  const baseVariantId = `${slotId}__${slugify(rarity)}__${slugify(edition)}`;
  if (g === 'mtg') {
    return `${baseVariantId}__${slugify(normFinish)}${normArt !== 'standard' ? `__${slugify(normArt)}` : ''}`;
  }
  if (g === 'riftbound') {
    const artSuffix = normArt !== 'standard' ? `__${slugify(normArt)}` : '';
    const finishSuffix = normFinish !== 'Normale' ? `__${slugify(normFinish)}` : '';
    return `${baseVariantId}${artSuffix}${finishSuffix}`;
  }
  return normArt === 'extended' ? `${baseVariantId}__extended` : baseVariantId;
}

function buildCanonicalInventoryId(variantId, language, gameId = '') {
  const canonicalLang = normalizeCanonicalLanguage(language, gameId);
  return `${variantId}__${slugify(canonicalLang)}`;
}

function inferFinishFromRarity(rarity) {
  const r = String(rarity || '').toLowerCase();
  if (r.includes('quarter century')) return 'Quarter Century Foil';
  if (r.includes('starlight')) return 'Starlight Prismatic';
  if (r.includes('ghost')) return '3D Ghost Holo';
  if (r.includes('ultimate')) return 'Embossed Ultimate Foil';
  if (r.includes('collector')) return 'Etched Collector Foil';
  if (r.includes('secret')) return 'Diagonal Secret Foil';
  if (r.includes('ultra') || r.includes('super') || r.includes('holo') || r.includes('foil') || r.includes('gold')) {
    return 'Foil';
  }
  return 'Non-Foil';
}

function fetchHttpsJson(url) {
  return new Promise((resolve) => {
    const req = https.get(
      url,
      { headers: { 'User-Agent': 'CardVault-4Level-Core/2.0', Accept: 'application/json' } },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try {
              resolve(JSON.parse(body));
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
    req.setTimeout(10000, () => {
      req.destroy();
      resolve(null);
    });
  });
}

class FourLevelCatalogStore {
  constructor(rootDir) {
    this.rootDir = rootDir;
    this.data = {
      version: 2,
      legacySyncedAtMs: 0,
      legacyLastUpdated: '',
      legacyLastUpdatedIso: '',
      lastScheduledPriceScanAt: null,
      processedOpIds: [],
      concepts: {},          // conceptId -> CardConcept
      sets: {},              // setId -> { setId, gameId, setCode, setName, hydratedFull: bool }
      expansionSlots: {},    // slotId -> ExpansionSlot
      variants: {},          // variantId -> CardVariant (includes externalIds & priceCache)
      inventory: {},         // inventoryId -> UserInventory
      expansionProgress: {}  // setId -> UserExpansionProgress (materialized summary)
    };
    this.loaded = false;
    this._dirty = this._createEmptyDirty();
    this._savePromise = Promise.resolve();
    this._lastSaveError = null;
  }

  _pruneProcessedOpIds(nowMs = Date.now()) {
    if (!Array.isArray(this.data.processedOpIds)) {
      this.data.processedOpIds = [];
      return;
    }
    const maxAgeMs = 30 * 24 * 60 * 60 * 1000;
    const seen = new Map();
    for (const entry of this.data.processedOpIds) {
      const id = typeof entry === 'string' ? entry.trim() : String(entry?.id || '').trim();
      if (!id) continue;
      const ts = typeof entry === 'object' && entry !== null && Number.isFinite(Number(entry.ts))
        ? Number(entry.ts)
        : nowMs;
      if (nowMs - ts > maxAgeMs) continue;
      seen.delete(id);
      seen.set(id, { id, ts });
    }
    const arr = Array.from(seen.values());
    if (arr.length > 1000) {
      arr.splice(0, arr.length - 1000);
    }
    this.data.processedOpIds = arr;
  }

  hasProcessedOpId(opId) {
    if (!opId) return false;
    const target = String(opId).trim();
    if (!target) return false;
    this._pruneProcessedOpIds();
    return this.data.processedOpIds.some((entry) =>
      typeof entry === 'string' ? entry === target : entry?.id === target
    );
  }

  recordProcessedOpId(opId) {
    if (!opId) return;
    const target = String(opId).trim();
    if (!target) return;
    const nowMs = Date.now();
    this._pruneProcessedOpIds(nowMs);
    const idx = this.data.processedOpIds.findIndex((entry) =>
      typeof entry === 'string' ? entry === target : entry?.id === target
    );
    if (idx >= 0) {
      this.data.processedOpIds.splice(idx, 1);
    }
    this.data.processedOpIds.push({ id: target, ts: nowMs });
    if (this.data.processedOpIds.length > 1000) {
      this.data.processedOpIds.splice(0, this.data.processedOpIds.length - 1000);
    }
    this._dirty.meta = true;
  }

  _createEmptyDirty() {
    return {
      concepts: new Set(),
      sets: new Set(),
      expansionSlots: new Set(),
      variants: new Set(),
      inventory: new Set(),
      deletedInventory: new Set(),
      expansionProgress: new Set(),
      meta: false
    };
  }

  async markLegacySynced(sourceMtimeMs = 0, lastUpdated = '', lastUpdatedIso = '') {
    this.data.legacySyncedAtMs = sourceMtimeMs || Date.now();
    if (lastUpdated) this.data.legacyLastUpdated = String(lastUpdated);
    if (lastUpdatedIso) this.data.legacyLastUpdatedIso = String(lastUpdatedIso);
    this._dirty.meta = true;
    await this.save();
  }

  async syncFromLegacyPortfolio(legacyPortfolio, sourceMtimeMs = 0) {
    const legacyCards = Array.isArray(legacyPortfolio?.cards) ? legacyPortfolio.cards : [];
    const existingInventory = this.data.inventory || {};
    const storeWasLoadedFromDb = this.loaded && Object.keys(existingInventory).length > 0;
    const storeLegacyIsoMs = this.data.legacyLastUpdatedIso ? Date.parse(this.data.legacyLastUpdatedIso) : 0;
    const legacyIsoMs = legacyPortfolio?.lastUpdatedIso ? Date.parse(legacyPortfolio.lastUpdatedIso) : 0;

    if (
      storeWasLoadedFromDb &&
      Number.isFinite(storeLegacyIsoMs) &&
      storeLegacyIsoMs > 0 &&
      Number.isFinite(legacyIsoMs) &&
      legacyIsoMs > 0 &&
      legacyIsoMs <= storeLegacyIsoMs
    ) {
      return;
    }

    const nextInventory = {};
    const touchedSets = new Set(Object.keys(this.data.sets || {}));

    for (const c of legacyCards) {
      const cGame = normalizeCanonicalGameId(c.game || c.gameId || 'yugioh');
      const existingVar = c.variantId && this.data.variants[c.variantId] ? this.data.variants[c.variantId] : null;
      let directVariant = existingVar;
      if (existingVar && cGame === 'riftbound') {
        const expectedId = buildCanonicalVariantId({
          gameId: cGame,
          slotId: existingVar.slotId,
          rarity: c.rarity || existingVar.rarity || 'Common',
          edition: c.edition || existingVar.edition || 'Standard',
          finish: c.finish || existingVar.finish || 'Normale',
          artVariant: c.artVariant || existingVar.artVariant || 'standard'
        });
        if (existingVar.variantId !== expectedId) {
          directVariant = null;
        }
      }
      const variant = directVariant || this.upsertCatalogChain({
        ...c,
        game: cGame,
        expansionCode: c.expansionCode || undefined,
        collectorNumber: c.collectorNumber || undefined
      }).variant;
      const lang = normalizeCanonicalLanguage(c.language, variant.gameId);
      const invId = buildCanonicalInventoryId(variant.variantId, lang, variant.gameId);
      const qty = Math.max(0, Number(c.quantity) || 1);
      if (qty <= 0) continue;

      const prev = existingInventory[invId];
      const prevIsoMs = prev?.updatedAt ? Date.parse(prev.updatedAt) : 0;
      const cardIsoMs = c.updatedAt ? Date.parse(c.updatedAt) : 0;

      // Se lo store è già stato caricato da Turso, non ricreare righe già eliminate a meno che il record legacy non sia strettamente più nuovo
      if (storeWasLoadedFromDb && !prev) {
        const cardStrictlyNewer = Number.isFinite(cardIsoMs) && cardIsoMs > 0 && (!Number.isFinite(storeLegacyIsoMs) || cardIsoMs > storeLegacyIsoMs);
        if (!cardStrictlyNewer) {
          continue;
        }
      }

      // Se esiste già in inventario ed è più recente del dato legacy, mantieni la quantità dello store a 4 livelli
      if (prev && Number.isFinite(prevIsoMs) && prevIsoMs > 0 && (!Number.isFinite(cardIsoMs) || prevIsoMs >= cardIsoMs)) {
        nextInventory[invId] = prev;
        touchedSets.add(variant.setId);
        continue;
      }

      if (nextInventory[invId]) {
        // Mai import additivo (+deltaQty) su inventoryId già presenti
        nextInventory[invId].quantity = Math.max(nextInventory[invId].quantity, qty);
      } else {
        nextInventory[invId] = {
          inventoryId: invId,
          gameId: normalizeCanonicalGameId(variant.gameId),
          setId: variant.setId,
          slotId: variant.slotId,
          conceptId: variant.conceptId,
          variantId: variant.variantId,
          language: lang,
          quantity: qty,
          roiSignature: prev?.roiSignature || null,
          ...(prev?.price !== undefined ? { price: prev.price } : {}),
          ...(prev?.priceSource ? { priceSource: prev.priceSource } : {}),
          updatedAt: c.updatedAt || prev?.updatedAt || new Date().toISOString()
        };
      }
      this._dirty.inventory.add(invId);
      this._dirty.deletedInventory.delete(invId);
      touchedSets.add(variant.setId);
    }

    for (const oldInvId of Object.keys(existingInventory)) {
      if (!nextInventory[oldInvId]) {
        const oldInv = existingInventory[oldInvId];
        const hasValidVariant = Boolean(oldInv?.variantId && this.data.variants[oldInv.variantId]);
        const oldIsoMs = oldInv?.updatedAt ? Date.parse(oldInv.updatedAt) : 0;
        const isNewerThanLegacy =
          hasValidVariant &&
          (storeWasLoadedFromDb ||
            (Number.isFinite(oldIsoMs) &&
              oldIsoMs > 0 &&
              (!Number.isFinite(legacyIsoMs) || legacyIsoMs <= 0 || oldIsoMs > legacyIsoMs)));

        if (isNewerThanLegacy) {
          nextInventory[oldInvId] = oldInv;
          if (oldInv.setId) touchedSets.add(oldInv.setId);
        } else {
          this._dirty.deletedInventory.add(oldInvId);
          this._dirty.inventory.delete(oldInvId);
        }
      }
    }

    this.data.inventory = nextInventory;
    for (const setId of touchedSets) {
      if (this.data.sets[setId]) {
        this.recomputeSetProgress(setId);
        this._dirty.expansionProgress.add(setId);
      }
    }

    this.data.legacySyncedAtMs = sourceMtimeMs || Date.now();
    this.data.legacyLastUpdated = String(legacyPortfolio?.lastUpdated || '');
    this.data.legacyLastUpdatedIso = String(legacyPortfolio?.lastUpdatedIso || '');
    this._dirty.meta = true;
    await this.save();
  }

  async ensureLoaded(legacyPortfolioGetter) {
    if (!this.loaded) {
      this.loaded = true;
      try {
        const fromDb = await dbClient.loadFourLevelStore();
        if (fromDb) {
          this.data = {
            version: 2,
            legacySyncedAtMs: 0,
            legacyLastUpdated: '',
            legacyLastUpdatedIso: '',
            processedOpIds: [],
            ...fromDb
          };
          this._pruneProcessedOpIds();
          // Source of Truth su Turso presente: non re-importare MAI da legacyPortfolioGetter
          return;
        }
        if (legacyPortfolioGetter) {
          // Bootstrap iniziale consentito solo se four_level_store su Turso è completamente assente/vergine
          const legacy = legacyPortfolioGetter();
          await this.syncFromLegacyPortfolio(legacy);
        }
      } catch (e) {
        console.error('[FourLevelCatalogStore] Errore caricamento da Turso:', e.message);
      }
    }
  }

  save() {
    const snapshot = this._dirty;
    this._dirty = this._createEmptyDirty();

    const hasChanges =
      snapshot.meta ||
      snapshot.concepts.size > 0 ||
      snapshot.sets.size > 0 ||
      snapshot.expansionSlots.size > 0 ||
      snapshot.variants.size > 0 ||
      snapshot.inventory.size > 0 ||
      snapshot.deletedInventory.size > 0 ||
      snapshot.expansionProgress.size > 0;

    if (!hasChanges) {
      return this._savePromise.then(() => ({ ok: !this._lastSaveError, error: this._lastSaveError }));
    }

    this._savePromise = this._savePromise
      .then(async () => {
        this._lastSaveError = null;
        await dbClient.saveFourLevelDelta(this.data, snapshot);
        return { ok: true, error: null };
      })
      .catch((e) => {
        this._lastSaveError = e.message || 'Errore salvataggio Turso';
        console.error('[FourLevelCatalogStore] Errore salvataggio su Turso:', e.message);
        return { ok: false, error: this._lastSaveError };
      });

    return this._savePromise;
  }

  flushSave() {
    return this._savePromise.then((res) => res || { ok: !this._lastSaveError, error: this._lastSaveError });
  }

  /**
   * Upserts Levels 1, 2, and 3 (Concept -> ExpansionSlot -> CardVariant)
   */
  upsertCatalogChain(raw) {
    const gameId = normalizeCanonicalGameId(raw.game || raw.gameId || 'yugioh');
    const mod = registry.getModule(gameId);
    const parsedCode = mod.expansionPolicy.parseSetCode(raw.code || raw.printedCode || '');

    const canonicalName = raw.englishName || raw.canonicalName || raw.name || 'Unknown Card';
    const normalizedPasscode = normalizePasscode(raw.passcode || raw.ygoId || '');

    // Risolvi eventuale CardConcept esistente tramite passcode canonico (aggrega ristampe/lingue senza duplicati)
    let conceptId = `${gameId}__${slugify(canonicalName)}`;
    if (normalizedPasscode) {
      const matchedByPasscode = Object.values(this.data.concepts).find(
        (c) => c.gameId === gameId && normalizePasscode(c.passcode) === normalizedPasscode
      );
      if (matchedByPasscode) {
        conceptId = matchedByPasscode.conceptId;
      }
    }

    // 1. CardConcept
    const existingConcept = this.data.concepts[conceptId] || {};
    const resolvedCanonicalName =
      raw.englishName || raw.canonicalName || existingConcept.canonicalName || raw.name || 'Unknown Card';
    const langIso = parsedCode.languageIso || raw.languageIso || (raw.language && /en/i.test(raw.language) ? 'en' : 'it');
    const localizedNames = {
      ...(existingConcept.localizedNames || {}),
      ...(raw.name ? { [langIso]: raw.name } : {}),
      ...(resolvedCanonicalName ? { en: resolvedCanonicalName } : {})
    };

    const normImg = String(raw.imageUrl || '').replace(/^http:\/\//i, 'https://').trim();
    const normImgLarge = String(raw.imageUrlLarge || raw.imageUrl || '').replace(/^http:\/\//i, 'https://').trim();
    const rawArtForConcept = String(raw.artVariant || '').trim().toLowerCase();
    const isAltPrintForConcept = Boolean(
      (rawArtForConcept && rawArtForConcept !== 'standard' && rawArtForConcept !== 'normal') ||
      /-\d+[a-z]+$/i.test(String(raw.code || raw.printedCode || '').trim()) ||
      /^(alternate art|showcase|overnumbered|signed)$/i.test(String(raw.rarity || '').trim())
    );
    const conceptImg = (!existingConcept.imageUrl && !isAltPrintForConcept)
      ? normImg
      : (existingConcept.imageUrl || '');
    const conceptImgLarge = (!existingConcept.imageUrlLarge && !isAltPrintForConcept)
      ? (normImgLarge || normImg)
      : (existingConcept.imageUrlLarge || existingConcept.imageUrl || '');

    this.data.concepts[conceptId] = {
      conceptId,
      gameId,
      canonicalName: resolvedCanonicalName,
      localizedNames,
      cardType: raw.cardType || existingConcept.cardType || '',
      attribute: raw.attribute || existingConcept.attribute || '',
      level: raw.level !== undefined ? raw.level : existingConcept.level,
      atk: raw.atk !== undefined ? raw.atk : existingConcept.atk,
      def: raw.def !== undefined ? raw.def : existingConcept.def,
      archetype: raw.archetype || existingConcept.archetype || '',
      passcode: normalizedPasscode || normalizePasscode(existingConcept.passcode || ''),
      hp: raw.hp !== undefined ? Number(raw.hp) : existingConcept.hp,
      oracleText: raw.desc || raw.oracleText || existingConcept.oracleText || '',
      imageUrl: conceptImg,
      imageUrlLarge: conceptImgLarge,
      legality: existingConcept.legality || 'Unlimited',
      ...((raw.mechanics || existingConcept.mechanics) ? { mechanics: raw.mechanics || existingConcept.mechanics } : {})
    };

    // Set Metadata (con printedTotal per la query Livello 2 su Frazione X/Y!)
    const setCode = (raw.expansionCode || parsedCode.setCode || 'MISC').toUpperCase();
    const setId = `${gameId}__${slugify(setCode)}`;
    const existingSet = this.data.sets[setId] || {};
    this.data.sets[setId] = {
      setId,
      gameId,
      setCode,
      setName: raw.expansion || existingSet.setName || setCode,
      printedTotal: raw.printedTotal ? Number(raw.printedTotal) : existingSet.printedTotal || null,
      iconUrl: raw.setIconUrl || existingSet.iconUrl || '',
      hydratedFull: Boolean(existingSet.hydratedFull)
    };

    // 2. ExpansionSlot
    const collectorNumber = String(raw.collectorNumber || parsedCode.collectorNumber || '001').toUpperCase();
    const slotId = `${setId}__slot_${slugify(collectorNumber)}`;
    const existingSlot = this.data.expansionSlots[slotId] || {};
    const isSecret = mod.expansionPolicy.isSecretSlot({
      rarity: raw.rarity,
      collectorNumber,
      isSecret: existingSlot.isSecret
    });

    const numOrder = parseInt(collectorNumber.replace(/\D/g, ''), 10) || 999;
    const candidatePrice = Number(raw.cmMin || raw.ctMin || raw.cmTrend || raw.ctTrend || 0);

    this.data.expansionSlots[slotId] = {
      slotId,
      gameId,
      setId,
      setCode,
      setName: this.data.sets[setId].setName,
      collectorNumber,
      slotOrder: numOrder,
      conceptId,
      isSecret,
      imageUrl: (!isAltPrintForConcept && normImg) ? normImg : (existingSlot.imageUrl || normImg || ''),
      imageUrlLarge: (!isAltPrintForConcept && (normImgLarge || normImg)) ? (normImgLarge || normImg) : (existingSlot.imageUrlLarge || normImgLarge || normImg || ''),
      minSlotPriceEur:
        existingSlot.minSlotPriceEur > 0 && candidatePrice > 0
          ? Math.min(existingSlot.minSlotPriceEur, candidatePrice)
          : candidatePrice || existingSlot.minSlotPriceEur || 0
    };

    // 3. CardVariant (with Marketplace Reconciliation Table & TTL Price Cache)
    const rarity = raw.rarity || 'Rare';
    const edition = raw.edition || '1st Edition';
    const finish = normalizeCanonicalFinish(raw.finish, gameId, rarity)
      || (gameId === 'riftbound' ? 'Normale' : inferFinishFromRarity(rarity));
    const rawArt = String(raw.artVariant || '').trim().toLowerCase();
    const artVariant = (gameId === 'mtg' || gameId === 'riftbound')
      ? (rawArt && rawArt !== 'normal' ? rawArt : 'standard')
      : (rawArt === 'extended' ? 'extended' : 'standard');
    const variantId = buildCanonicalVariantId({
      gameId,
      slotId,
      rarity,
      edition,
      finish,
      artVariant
    });
    const existingVar = this.data.variants[variantId] || {};
    const bpIdVal = raw.blueprintId || raw.cardtraderBlueprintId || null;
    const scryfallIdVal = raw.scryfallId || raw.externalIds?.scryfallId || null;
    const dotggIdVal = raw.dotggId || raw.externalIds?.dotggId || null;

    const cmTrend = Number(raw.cmTrend ?? existingVar.priceCache?.cmTrend ?? 0);
    const cmMin = Number(raw.cmMin ?? existingVar.priceCache?.cmMin ?? 0);
    const ctTrend = Number(raw.ctTrend ?? existingVar.priceCache?.ctTrend ?? 0);
    const ctMin = Number(raw.ctMin ?? existingVar.priceCache?.ctMin ?? 0);
    const ebTrend = Number(raw.ebTrend ?? existingVar.priceCache?.ebTrend ?? 0);

    this.data.variants[variantId] = {
      variantId,
      gameId,
      setId,
      slotId,
      conceptId,
      printedCode: raw.code || `${setCode}-${collectorNumber}`,
      rarity,
      finish,
      edition,
      artVariant,
      visualHint: mod.describeVariantVisualCues({ rarity, finish, edition }),
      imageUrl: normImg || existingVar.imageUrl || '',
      imageUrlLarge: normImgLarge || existingVar.imageUrlLarge || normImg || existingVar.imageUrl || '',
      // Tabella di Riconciliazione ID Esterni Marketplace (Sezione 3)
      externalIds: {
        ...(existingVar.externalIds || {}),
        ...(bpIdVal ? { cardtraderBlueprintId: bpIdVal } : {}),
        ...(scryfallIdVal ? { scryfallId: String(scryfallIdVal).trim() } : {}),
        ...(dotggIdVal ? { dotggId: String(dotggIdVal).trim() } : {}),
        ...(raw.cardTraderUrl ? { cardtraderUrl: raw.cardTraderUrl } : {}),
        ...(raw.ygoprodeckUrl ? { ygoprodeckUrl: raw.ygoprodeckUrl } : {}),
        cardmarketSearchKey: `${setCode}-${collectorNumber}`
      },
      ...(existingVar.priceStats ? { priceStats: existingVar.priceStats } : {}),
      priceCache: {
        cmMin,
        cmTrend,
        ...(raw.cmIsEstimate !== undefined || existingVar.priceCache?.cmIsEstimate !== undefined
          ? { cmIsEstimate: Boolean(raw.cmIsEstimate ?? existingVar.priceCache?.cmIsEstimate) }
          : {}),
        ctMin,
        ctTrend,
        ebTrend,
        marketAvgEur:
          raw.marketAvgEur !== undefined
            ? Number(raw.marketAvgEur) || 0
            : ([cmTrend, ctTrend, ebTrend].filter((p) => p > 0).reduce((a, b, _, arr) => a + b / arr.length, 0) || 0),
        ...(raw.priceSource || existingVar.priceCache?.priceSource
          ? { priceSource: raw.priceSource || existingVar.priceCache?.priceSource }
          : {}),
        ...(raw.finishFallback || existingVar.priceCache?.finishFallback
          ? { finishFallback: raw.finishFallback || existingVar.priceCache?.finishFallback }
          : {}),
        pricingVersion: Number(raw.pricingVersion ?? existingVar.priceCache?.pricingVersion ?? 2),
        updatedAt: new Date().toISOString(),
        ttlExpiresAt: Date.now() + PRICE_TTL_MS
      }
    };

    this._dirty.concepts.add(conceptId);
    this._dirty.sets.add(setId);
    this._dirty.expansionSlots.add(slotId);
    this._dirty.variants.add(variantId);

    return {
      concept: this.data.concepts[conceptId],
      slot: this.data.expansionSlots[slotId],
      variant: this.data.variants[variantId],
      set: this.data.sets[setId],
      parsedCode
    };
  }

  /**
   * 4. UserInventory upsert/increment + Incremental Materialized UserExpansionProgress update!
   * Returns exact before/after expansion progress so the scanner can show:
   * "Nuova per Espansione X: 74% -> 75%" (or "+1 copia -> x2")!
   */
  addOrUpdateInventory({ variantId, language = 'Italiano (ITA)', deltaQty = 1, roiSignature = null }) {
    const variant = this.data.variants[variantId];
    if (!variant) throw new Error(`Variante non trovata: ${variantId}`);

    const setBefore = this.recomputeSetProgress(variant.setId);
    const prevPct = setBefore ? setBefore.fullSet.pct : 0;

    const canonicalLang = normalizeCanonicalLanguage(language, variant.gameId);
    const invId = buildCanonicalInventoryId(variantId, canonicalLang, variant.gameId);
    const existing = this.data.inventory[invId];
    const prevSlotOwned = this.isSlotOwned(variant.slotId);

    const nextQty = Math.max(0, (existing ? existing.quantity : 0) + deltaQty);
    if (nextQty === 0) {
      delete this.data.inventory[invId];
      this._dirty.deletedInventory.add(invId);
      this._dirty.inventory.delete(invId);
    } else {
      // Keep running average of confirmed ROI signatures for Banda B disambiguation
      let mergedRoi = existing?.roiSignature || null;
      if (Array.isArray(roiSignature) && roiSignature.length > 0) {
        if (Array.isArray(mergedRoi) && mergedRoi.length === roiSignature.length) {
          mergedRoi = mergedRoi.map((v, i) => Number(((v * 0.6) + (roiSignature[i] * 0.4)).toFixed(4)));
        } else {
          mergedRoi = roiSignature;
        }
      }

      this.data.inventory[invId] = {
        inventoryId: invId,
        gameId: variant.gameId,
        setId: variant.setId,
        slotId: variant.slotId,
        conceptId: variant.conceptId,
        variantId,
        language: canonicalLang,
        quantity: nextQty,
        deckAssignments: this.normalizeDeckAssignments(existing?.deckAssignments, nextQty),
        roiSignature: mergedRoi,
        updatedAt: new Date().toISOString()
      };
      this._dirty.inventory.add(invId);
      this._dirty.deletedInventory.delete(invId);
    }

    const setAfter = this.recomputeSetProgress(variant.setId);
    this._dirty.expansionProgress.add(variant.setId);
    const nextPct = setAfter ? setAfter.fullSet.pct : 0;
    const setObj = this.data.sets[variant.setId];
    const isNewSlotForSet = !prevSlotOwned && nextQty > 0;

    this.save();

    return {
      inventoryItem: this.data.inventory[invId] || null,
      isNewSlotForSet,
      expansionDeltaBadge: isNewSlotForSet
        ? `Nuova per ${setObj?.setName || variant.setId}: ${prevPct}% → ${nextPct}%`
        : `${setObj?.setName || ''}: x${nextQty} copie in inventario (${nextPct}% set)`,
      setProgress: setAfter
    };
  }

  /**
   * Ricerca diretta nell'inventario utente per id/inventoryId, variantId o chiave composta
   * (cardId/name + setCode + rarity + edition + language), senza richiedere la presenza
   * della variante nel catalogo statico a 4 livelli.
   */
  findInventoryItem({
    inventoryId = null,
    id = null,
    key = null,
    variantId = null,
    slotId = null,
    code = null,
    cardId = null,
    name = null,
    setCode = null,
    rarity = null,
    finish = null,
    artVariant = null,
    edition = null,
    language = null,
    gameId = null
  } = {}) {
    const norm = (v) => String(v || '').trim().toLowerCase();
    const normGame = (g) => normalizeCanonicalGameId(g);

    // a) Match esatto per id / inventoryId / key / variantId
    const targetId = inventoryId || id || key;
    if (targetId && this.data.inventory[targetId]) {
      return this.data.inventory[targetId];
    }

    const items = Object.values(this.data.inventory || {});
    if (targetId) {
      const byId = items.find(
        (inv) => inv.inventoryId === targetId || inv.id === targetId || inv.key === targetId
      );
      if (byId) return byId;
    }

    if (variantId) {
      if (language) {
        const canonicalLang = normalizeCanonicalLanguage(language, gameId);
        const directKey = buildCanonicalInventoryId(variantId, canonicalLang, gameId);
        if (this.data.inventory[directKey]) return this.data.inventory[directKey];
        const rawKey = `${variantId}__${slugify(language)}`;
        if (this.data.inventory[rawKey]) return this.data.inventory[rawKey];
        const byVarLang = items.find(
          (inv) =>
            inv.variantId === variantId &&
            (norm(inv.language) === norm(language) || norm(normalizeCanonicalLanguage(inv.language, inv.gameId || gameId)) === norm(canonicalLang))
        );
        if (byVarLang) return byVarLang;
      }
      const byVar = items.find((inv) => inv.variantId === variantId);
      if (byVar) return byVar;
    }

    const targetCardId = norm(cardId);
    const targetName = norm(name);
    const targetSet = norm(setCode);
    const targetRarity = norm(rarity);
    const targetEdition = norm(edition);
    const targetLang = norm(language);
    const targetGame = gameId ? normGame(gameId) : '';

    if (!targetCardId && !targetName) return null;

    const matchesItem = (inv, { strictLangEdition }) => {
      const variant = this.data.variants[inv.variantId] || {};
      const slot = this.data.expansionSlots[inv.slotId] || {};
      const concept = this.data.concepts[inv.conceptId] || {};

      if (targetGame) {
        const itemGame = normGame(inv.gameId || variant.gameId || concept.gameId);
        if (itemGame && itemGame !== targetGame) return false;
      }

      const cardMatch =
        (targetCardId &&
          (norm(inv.conceptId) === targetCardId ||
            norm(inv.cardId) === targetCardId ||
            norm(concept.passcode) === targetCardId)) ||
        (targetName &&
          (norm(inv.name) === targetName ||
            norm(inv.englishName) === targetName ||
            norm(concept.localizedNames?.it) === targetName ||
            norm(concept.canonicalName) === targetName));
      if (!cardMatch) return false;

      if (targetSet) {
        const itemSet = norm(inv.setCode || slot.setCode || variant.printedCode || inv.code);
        if (itemSet && itemSet !== targetSet) return false;
      }
      if (targetRarity) {
        const itemRarity = norm(inv.rarity || variant.rarity);
        if (itemRarity && itemRarity !== targetRarity) return false;
      }

      if (strictLangEdition) {
        if (targetEdition) {
          const itemEdition = norm(inv.edition || variant.edition);
          if (itemEdition !== targetEdition) return false;
        }
        if (targetLang && norm(inv.language) !== targetLang) return false;
      }

      return true;
    };

    // b) Match esatto per (gameId + setCode + rarity + edition + language) + (cardId || name)
    const exactMetaMatch = items.find((inv) => matchesItem(inv, { strictLangEdition: true }));
    if (exactMetaMatch) return exactMetaMatch;

    // c) Match rilassato per (gameId + setCode + rarity) + (cardId || name) ignorando language ed edition
    const relaxedMatch = items.find((inv) => matchesItem(inv, { strictLangEdition: false }));
    if (relaxedMatch) return relaxedMatch;

    // d) Match fisico per (canonicalGameId, slotId/code normalizzato, language, finish, artVariant)
    const targetCodeNorm = norm(code || setCode);
    const targetSlotNorm = norm(slotId);
    const targetFinishNorm = norm(finish);
    const targetArtNorm = norm(artVariant || 'standard');
    if (targetGame && (targetSlotNorm || targetCodeNorm)) {
      const physicalMatch = items.find((inv) => {
        const variant = this.data.variants[inv.variantId] || {};
        const slot = this.data.expansionSlots[inv.slotId] || {};
        const concept = this.data.concepts[inv.conceptId] || {};
        const invGame = normGame(inv.gameId || variant.gameId || concept.gameId);
        if (invGame !== targetGame) return false;
        if (targetLang && norm(inv.language) !== targetLang) return false;

        const invArt = norm(variant.artVariant || inv.artVariant || 'standard');
        if (invArt !== targetArtNorm) return false;

        const invFinish = norm(variant.finish || inv.finish);
        if (targetFinishNorm && invFinish && invFinish !== targetFinishNorm) return false;

        if (targetSlotNorm && norm(inv.slotId) === targetSlotNorm) return true;
        const invCode = norm(variant.printedCode || inv.code || (slot.setCode && slot.collectorNumber ? `${slot.setCode}-${slot.collectorNumber}` : ''));
        return Boolean(targetCodeNorm && invCode && invCode === targetCodeNorm);
      });
      if (physicalMatch) return physicalMatch;
    }

    return null;
  }

  /**
   * Aggiorna lingua e codice set di una voce esistente in UserInventory.
   */
  updateInventoryLanguage(existingInv, { language, code = null } = {}) {
    if (!existingInv || !language) return null;
    const oldInvId = existingInv.inventoryId;
    const canonicalLang = normalizeCanonicalLanguage(language, existingInv.gameId);
    const newInvId = existingInv.variantId
      ? buildCanonicalInventoryId(existingInv.variantId, canonicalLang, existingInv.gameId)
      : oldInvId;
    const nextCode = code || existingInv.code;
    const nextSetCode = code || existingInv.setCode;

    if (newInvId !== oldInvId && oldInvId) {
      delete this.data.inventory[oldInvId];
      this._dirty.deletedInventory.add(oldInvId);
      this._dirty.inventory.delete(oldInvId);
    }

    const updated = {
      ...existingInv,
      inventoryId: newInvId,
      language: canonicalLang,
      ...(nextCode ? { code: nextCode } : {}),
      ...(nextSetCode ? { setCode: nextSetCode } : {}),
      updatedAt: new Date().toISOString()
    };

    this.data.inventory[newInvId] = updated;
    this._dirty.inventory.add(newInvId);
    this._dirty.deletedInventory.delete(newInvId);
    this.save();
    return updated;
  }

  /**
   * Imposta la quantità esatta di una voce in UserInventory (0 = elimina la riga).
   */
  setDirectInventoryQuantity(existingInv, nextQuantity) {
    const nextQty = Math.max(0, Math.floor(Number(nextQuantity) || 0));
    const currentQty = Math.max(0, Number(existingInv?.quantity) || 0);
    return this.adjustDirectInventory(existingInv, { deltaQty: nextQty - currentQty });
  }

  /**
   * Aggiorna direttamente una voce già presente in UserInventory (+1, -1 o rimozione a 0)
   * usando i dati del catalogo a 4 livelli solo come arricchimento opzionale.
   */
  adjustDirectInventory(existingInv, { deltaQty = 1, roiSignature = null } = {}) {
    const invId = existingInv.inventoryId;
    const setId = existingInv.setId;
    const setBefore = setId && this.data.sets[setId] ? this.recomputeSetProgress(setId) : null;
    const prevPct = setBefore ? setBefore.fullSet.pct : 0;
    const prevSlotOwned = existingInv.slotId ? this.isSlotOwned(existingInv.slotId) : false;

    const nextQty = Math.max(0, (Number(existingInv.quantity) || 0) + (Number(deltaQty) || 0));
    if (nextQty === 0) {
      delete this.data.inventory[invId];
      this._dirty.deletedInventory.add(invId);
      this._dirty.inventory.delete(invId);
    } else {
      let mergedRoi = existingInv.roiSignature || null;
      if (Array.isArray(roiSignature) && roiSignature.length > 0) {
        if (Array.isArray(mergedRoi) && mergedRoi.length === roiSignature.length) {
          mergedRoi = mergedRoi.map((v, i) => Number((v * 0.6 + roiSignature[i] * 0.4).toFixed(4)));
        } else {
          mergedRoi = roiSignature;
        }
      }

      this.data.inventory[invId] = {
        ...existingInv,
        quantity: nextQty,
        deckAssignments: this.normalizeDeckAssignments(existingInv.deckAssignments, nextQty),
        roiSignature: mergedRoi,
        updatedAt: new Date().toISOString()
      };
      this._dirty.inventory.add(invId);
      this._dirty.deletedInventory.delete(invId);
    }

    let setAfter = null;
    if (setId && this.data.sets[setId]) {
      setAfter = this.recomputeSetProgress(setId);
      this._dirty.expansionProgress.add(setId);
    }
    const nextPct = setAfter ? setAfter.fullSet.pct : 0;
    const setObj = setId ? this.data.sets[setId] : null;
    const isNewSlotForSet = !prevSlotOwned && nextQty > 0;

    this.save();

    return {
      inventoryItem: this.data.inventory[invId] || null,
      isNewSlotForSet,
      expansionDeltaBadge: isNewSlotForSet
        ? `Nuova per ${setObj?.setName || setId}: ${prevPct}% → ${nextPct}%`
        : `${setObj?.setName || ''}: x${nextQty} copie in inventario (${nextPct}% set)`,
      setProgress: setAfter
    };
  }

  isSlotOwned(slotId) {
    return Object.values(this.data.inventory).some(
      (inv) => inv.slotId === slotId && inv.quantity > 0
    );
  }

  importLegacyPortfolioCards(legacyCards) {
    for (const c of legacyCards || []) {
      const { variant } = this.upsertCatalogChain(c);
      const canonicalLang = normalizeCanonicalLanguage(c.language, variant.gameId);
      const invId = buildCanonicalInventoryId(variant.variantId, canonicalLang, variant.gameId);
      if (!this.data.inventory[invId]) {
        this.data.inventory[invId] = {
          inventoryId: invId,
          gameId: variant.gameId,
          setId: variant.setId,
          slotId: variant.slotId,
          conceptId: variant.conceptId,
          variantId: variant.variantId,
          language: canonicalLang,
          quantity: Number(c.quantity) || 1,
          roiSignature: null,
          updatedAt: c.updatedAt || new Date().toISOString()
        };
      }
    }
    for (const setId of Object.keys(this.data.sets)) {
      this.recomputeSetProgress(setId);
    }
  }

  /**
   * Aggregazione Incrementale UserExpansionProgress (Base Set, Full Set, Master Set, Playset + Costo Residuo)
   */
  recomputeSetProgress(setId, languageFilter = null) {
    const setMeta = this.data.sets[setId];
    if (!setMeta) return null;

    const mod = registry.getModule(setMeta.gameId);
    const playsetLimit = mod.expansionPolicy.playsetLimit || 3;

    const slots = Object.values(this.data.expansionSlots)
      .filter((s) => s.setId === setId)
      .sort((a, b) => a.slotOrder - b.slotOrder);
    const variants = Object.values(this.data.variants).filter((v) => v.setId === setId);
    const invItems = Object.values(this.data.inventory).filter(
      (inv) =>
        inv.setId === setId &&
        inv.quantity > 0 &&
        (!languageFilter || inv.language === languageFilter)
    );

    const qtyBySlot = new Map();
    const qtyByVariant = new Map();
    for (const inv of invItems) {
      qtyBySlot.set(inv.slotId, (qtyBySlot.get(inv.slotId) || 0) + inv.quantity);
      qtyByVariant.set(inv.variantId, (qtyByVariant.get(inv.variantId) || 0) + inv.quantity);
    }

    const baseSlots = slots.filter((s) => !s.isSecret);
    const ownedBaseSlots = baseSlots.filter((s) => (qtyBySlot.get(s.slotId) || 0) >= 1);
    const missingBaseCost = baseSlots
      .filter((s) => !qtyBySlot.has(s.slotId))
      .reduce((acc, s) => acc + (Number(s.minSlotPriceEur) || 0), 0);

    const ownedFullSlots = slots.filter((s) => (qtyBySlot.get(s.slotId) || 0) >= 1);
    const missingFullCost = slots
      .filter((s) => !qtyBySlot.has(s.slotId))
      .reduce((acc, s) => acc + (Number(s.minSlotPriceEur) || 0), 0);

    const ownedVariants = variants.filter((v) => (qtyByVariant.get(v.variantId) || 0) >= 1);
    const missingMasterCost = variants
      .filter((v) => !qtyByVariant.has(v.variantId))
      .reduce((acc, v) => acc + (Number(v.priceCache?.marketAvgEur || v.priceCache?.cmTrend) || 0), 0);

    const playsetCompletedSlots = slots.filter(
      (s) => (qtyBySlot.get(s.slotId) || 0) >= playsetLimit
    );

    const pct = (n, d) => (d > 0 ? Math.round((n / d) * 100) : 0);

    const summary = {
      setId,
      gameId: setMeta.gameId,
      setCode: setMeta.setCode,
      setName: setMeta.setName,
      hydratedFull: Boolean(setMeta.hydratedFull),
      playsetLimit,
      baseSet: {
        owned: ownedBaseSlots.length,
        total: baseSlots.length,
        pct: pct(ownedBaseSlots.length, baseSlots.length),
        missingCostEur: Number(missingBaseCost.toFixed(2))
      },
      fullSet: {
        owned: ownedFullSlots.length,
        total: slots.length,
        pct: pct(ownedFullSlots.length, slots.length),
        missingCostEur: Number(missingFullCost.toFixed(2))
      },
      masterSet: {
        owned: ownedVariants.length,
        total: variants.length,
        pct: pct(ownedVariants.length, variants.length),
        missingCostEur: Number(missingMasterCost.toFixed(2))
      },
      playset: {
        owned: playsetCompletedSlots.length,
        total: slots.length,
        pct: pct(playsetCompletedSlots.length, slots.length)
      },
      updatedAt: new Date().toISOString()
    };

    this.data.expansionProgress[setId] = summary;
    return summary;
  }

  /**
   * Scarica l'intera lista slot e varianti reali di un'espansione Yu-Gi-Oh! da YGOPRODeck
   * così la Binder View 3x3 e la disambiguazione Banda A/B/C conoscono TUTTI gli slot e tutte le rarità del set!
   */
  async hydrateYugiohExpansionSlots(setId) {
    const setMeta = this.data.sets[setId];
    if (!setMeta || setMeta.gameId !== 'yugioh' || setMeta.hydratedFull) return setMeta;
    if (!setMeta.setName || setMeta.setName.length < 3) return setMeta;

    const apiData = await fetchHttpsJson(
      `https://db.ygoprodeck.com/api/v7/cardinfo.php?cardset=${encodeURIComponent(setMeta.setName)}`
    );
    if (!apiData || !Array.isArray(apiData.data)) return setMeta;

    for (const c of apiData.data) {
      const imgSmall = c.card_images?.[0]?.image_url_small || '';
      const imgLarge = c.card_images?.[0]?.image_url || '';
      const matchingSets = (c.card_sets || []).filter(
        (cs) => cs.set_name && cs.set_name.toLowerCase() === setMeta.setName.toLowerCase()
      );

      for (const cs of matchingSets) {
        const setPrice = Number(cs.set_price) || Number(c.card_prices?.[0]?.cardmarket_price) || 0.50;
        const eurEst = Number((setPrice * 0.92).toFixed(2));
        this.upsertCatalogChain({
          game: 'yugioh',
          name: c.name,
          englishName: c.name,
          passcode: c.id ? String(c.id) : '',
          expansion: cs.set_name,
          expansionCode: setMeta.setCode,
          code: cs.set_code,
          rarity: cs.set_rarity || 'Common',
          edition: '1st Edition',
          cardType: c.type,
          attribute: c.attribute,
          level: c.level,
          atk: c.atk,
          def: c.def,
          archetype: c.archetype,
          desc: c.desc,
          imageUrl: imgSmall,
          imageUrlLarge: imgLarge,
          cmMin: eurEst,
          cmTrend: eurEst
        });
      }
    }

    this.data.sets[setId].hydratedFull = true;
    this._dirty.sets.add(setId);
    this.recomputeSetProgress(setId);
    this._dirty.expansionProgress.add(setId);
    await this.save();
    return this.data.sets[setId];
  }

  /**
   * Restituisce i dati completi per la Binder View (3x3 o 4x3) e la Want List esportabile
   */
  getBinderView(setId) {
    const progress = this.recomputeSetProgress(setId);
    if (!progress) return null;

    const slots = Object.values(this.data.expansionSlots)
      .filter((s) => s.setId === setId)
      .sort((a, b) => a.slotOrder - b.slotOrder);

    const invBySlot = new Map();
    for (const inv of Object.values(this.data.inventory)) {
      if (inv.setId === setId && inv.quantity > 0) {
        const list = invBySlot.get(inv.slotId) || [];
        list.push(inv);
        invBySlot.set(inv.slotId, list);
      }
    }

    const binderSlots = slots.map((slot) => {
      const concept = this.data.concepts[slot.conceptId] || {};
      const slotVariants = Object.values(this.data.variants).filter((v) => v.slotId === slot.slotId);
      const ownedList = invBySlot.get(slot.slotId) || [];
      const totalQty = ownedList.reduce((s, i) => s + i.quantity, 0);

      return {
        slotId: slot.slotId,
        collectorNumber: slot.collectorNumber,
        isSecret: slot.isSecret,
        owned: totalQty > 0,
        quantity: totalQty,
        minPriceEur: slot.minSlotPriceEur,
        canonicalName: concept.canonicalName,
        localizedName: concept.localizedNames?.it || concept.canonicalName,
        imageUrl: slot.imageUrl || concept.imageUrl || concept.imageUrlLarge || '',
        variantsCount: slotVariants.length,
        ownedVariantsCount: new Set(ownedList.map((i) => i.variantId)).size,
        rarities: slotVariants.map((v) => v.rarity)
      };
    });

    const missingWantListText = binderSlots
      .filter((s) => !s.owned)
      .map((s) => `1x ${s.canonicalName} (${progress.setCode}-${s.collectorNumber}) [~€${Number(s.minPriceEur || 0).toFixed(2)}]`)
      .join('\n');

    return {
      progress,
      slots: binderSlots,
      missingWantListText
    };
  }

  /**
   * Confronto ROI (Sezione 2 - Banda B):
   * Confronta il vettore cromatico/luminanza estratto sulle sole micro-zone discriminanti (IRoiProfile)
   * con le varianti dello stesso slot già archiviate e confermate dall'utente!
   */
  findRoiMatchedVariant(slotId, incomingRoiSignature, gameId = 'yugioh') {
    if (!Array.isArray(incomingRoiSignature) || incomingRoiSignature.length === 0) return null;
    const mod = registry.getModule(gameId);
    const threshold = mod.roiProfile?.matchThreshold || 0.82;

    const archivedInv = Object.values(this.data.inventory).filter(
      (inv) =>
        inv.slotId === slotId &&
        inv.quantity > 0 &&
        Array.isArray(inv.roiSignature) &&
        inv.roiSignature.length === incomingRoiSignature.length
    );

    let bestMatch = null;
    let bestScore = 0;

    for (const inv of archivedInv) {
      // Normalized Manhattan similarity in [0..1]
      let diffSum = 0;
      for (let i = 0; i < incomingRoiSignature.length; i++) {
        diffSum += Math.abs(incomingRoiSignature[i] - inv.roiSignature[i]);
      }
      const meanDiff = diffSum / incomingRoiSignature.length;
      const similarity = Math.max(0, 1 - meanDiff);
      if (similarity >= threshold && similarity > bestScore) {
        bestScore = similarity;
        bestMatch = {
          variantId: inv.variantId,
          language: inv.language,
          similarity: Number(similarity.toFixed(3))
        };
      }
    }

    return bestMatch;
  }

  normalizeDeckAssignments(rawAssignments, maxQty = Infinity) {
    if (!Array.isArray(rawAssignments) || rawAssignments.length === 0) return [];
    const merged = [];
    const byLower = new Map();
    for (const entry of rawAssignments) {
      if (!entry || typeof entry !== 'object') continue;
      const deckName = String(entry.deckName || '').trim();
      const qty = Math.floor(Number(entry.qty) || 0);
      if (!deckName || qty < 1) continue;
      const key = deckName.toLowerCase();
      if (byLower.has(key)) {
        merged[byLower.get(key)].qty += qty;
      } else {
        byLower.set(key, merged.length);
        merged.push({ deckName, qty });
      }
    }
    if (!Number.isFinite(maxQty) || maxQty < 0) {
      return maxQty === 0 ? [] : merged;
    }
    let total = merged.reduce((s, a) => s + a.qty, 0);
    if (total <= maxQty) return merged;
    let excess = total - maxQty;
    for (let i = merged.length - 1; i >= 0 && excess > 0; i--) {
      const take = Math.min(merged[i].qty, excess);
      merged[i].qty -= take;
      excess -= take;
    }
    return merged.filter((a) => a.qty > 0);
  }

  updateVariantPriceStats(variant, newPrice, prevPrice = null, nowIso = new Date().toISOString()) {
    const numNew = Number(newPrice);
    if (!variant || !Number.isFinite(numNew) || numNew <= 0) return null;
    const roundedNew = Number(numNew.toFixed(2));
    const currentPrice = prevPrice !== null && prevPrice !== undefined
      ? Number(prevPrice) || 0
      : Number(
          variant.priceCache?.marketAvgEur ||
          variant.priceCache?.cmTrend ||
          variant.priceCache?.ctTrend ||
          variant.priceCache?.cmMin ||
          variant.priceCache?.ctMin ||
          0
        ) || 0;

    const stats = { ...(variant.priceStats || {}) };
    if (currentPrice > 0 && roundedNew !== Number(currentPrice.toFixed(2))) {
      stats.previousEur = Number(currentPrice.toFixed(2));
      stats.lastDeltaEur = Number((roundedNew - currentPrice).toFixed(2));
      stats.lastDeltaPct = Number((((roundedNew - currentPrice) / currentPrice) * 100).toFixed(1));
    }
    if (!stats.minEur || stats.minEur <= 0 || roundedNew < stats.minEur) {
      stats.minEur = roundedNew;
      stats.minAt = nowIso;
    }
    if (!stats.maxEur || stats.maxEur <= 0 || roundedNew > stats.maxEur) {
      stats.maxEur = roundedNew;
      stats.maxAt = nowIso;
    }
    stats.lastScannedAt = nowIso;

    const dayKey = nowIso.slice(0, 10);
    const history = Array.isArray(stats.history) ? stats.history.map((h) => ({ ...h })) : [];
    if (history.length > 0 && history[history.length - 1].d === dayKey) {
      history[history.length - 1].p = roundedNew;
    } else {
      history.push({ d: dayKey, p: roundedNew });
    }
    stats.history = history.slice(-12);

    variant.priceStats = stats;
    this._dirty.variants.add(variant.variantId);
    return stats;
  }

  /**
   * Restituisce l'inventario arricchito per il compartimento attivo (Zero silos ciechi, isolamento logico per gameId)
   */
  getEnrichedInventory(gameId = null) {
    const targetGameId = gameId ? normalizeCanonicalGameId(gameId) : null;
    const items = Object.values(this.data.inventory).filter(
      (inv) => inv.quantity > 0 && (!targetGameId || normalizeCanonicalGameId(inv.gameId) === targetGameId)
    );

    return items
      .map((inv) => {
        const variant = this.data.variants[inv.variantId] || {};
        const slot = this.data.expansionSlots[inv.slotId] || {};
        const concept = this.data.concepts[inv.conceptId] || {};
        const deckAssignments = this.normalizeDeckAssignments(inv.deckAssignments, inv.quantity);
        const assignedQty = deckAssignments.reduce((s, a) => s + a.qty, 0);
        const freeQty = Math.max(0, (Number(inv.quantity) || 0) - assignedQty);
        return {
          ...inv,
          deckAssignments,
          assignedQty,
          freeQty,
          name: concept.localizedNames?.it || concept.canonicalName || 'Carta',
          englishName: concept.canonicalName || '',
          cardType: concept.cardType || '',
          attribute: concept.attribute || '',
          level: concept.level,
          atk: concept.atk,
          def: concept.def,
          archetype: concept.archetype || '',
          oracleText: concept.oracleText || '',
          imageUrl: inv.imageUrl || variant.imageUrl || slot.imageUrl || concept.imageUrl || '',
          imageUrlLarge:
            inv.imageUrlLarge ||
            variant.imageUrlLarge ||
            slot.imageUrlLarge ||
            concept.imageUrlLarge ||
            inv.imageUrl ||
            variant.imageUrl ||
            slot.imageUrl ||
            concept.imageUrl ||
            '',
          setCode: slot.setCode || '',
          expansion: slot.setName || '',
          collectorNumber: slot.collectorNumber || '',
          code: variant.printedCode || '',
          rarity: variant.rarity || '',
          finish: variant.finish || '',
          edition: variant.edition || '',
          artVariant: variant.artVariant || 'standard',
          visualHint: variant.visualHint || '',
          externalIds: variant.externalIds || {},
          ...(concept.mechanics ? { mechanics: concept.mechanics } : {}),
          ...(variant.priceCache?.priceSource ? { priceSource: variant.priceCache.priceSource } : {}),
          ...(variant.priceCache?.cmIsEstimate !== undefined ? { cmIsEstimate: Boolean(variant.priceCache.cmIsEstimate) } : {}),
          ...(variant.priceCache?.finishFallback ? { finishFallback: variant.priceCache.finishFallback } : {}),
          ...(variant.priceStats ? { priceStats: variant.priceStats } : {}),
          price:
            Number(
              variant.priceCache?.marketAvgEur ||
                variant.priceCache?.cmTrend ||
                variant.priceCache?.ctTrend ||
                variant.priceCache?.cmMin ||
                variant.priceCache?.ctMin ||
                0
            ) || 0,
          prices: variant.priceCache || {}
        };
      })
      .sort((a, b) => (b.prices?.marketAvgEur || 0) - (a.prices?.marketAvgEur || 0));
  }

  /**
   * Proiezione deterministica dello store legacy `cards` derivata 1:1 da four_level_store.
   */
  toLegacyCards() {
    const items = this.getEnrichedInventory(null);
    return items.map((item, idx) => {
      const pc = item.prices || {};
      const numId = idx + 1;
      const resolvedPrice = Number(item.price || pc.marketAvgEur || pc.cmTrend || pc.ctTrend || pc.cmMin || pc.ctMin || 0) || 0;
      return {
        id: numId,
        num: numId,
        inventoryId: item.inventoryId,
        game: normalizeCanonicalGameId(item.gameId || 'yugioh'),
        name: item.name || item.englishName || 'Carta',
        englishName: item.englishName || item.name || '',
        expansion: item.expansion || '',
        ...(item.setCode ? { expansionCode: item.setCode } : {}),
        ...(item.collectorNumber ? { collectorNumber: item.collectorNumber } : {}),
        ...(item.variantId ? { variantId: item.variantId } : {}),
        code: item.code || (item.setCode && item.collectorNumber ? `${item.setCode}-${item.collectorNumber}` : ''),
        rarity: item.rarity || 'Common',
        finish: item.finish || 'Standard',
        edition: item.edition || 'Standard',
        artVariant: item.artVariant || 'standard',
        language: item.language || 'Italiano (ITA)',
        condition: 'Near Mint',
        quantity: Math.max(1, Number(item.quantity) || 1),
        cmMin: Number(pc.cmMin) || 0,
        cmTrend: Number(pc.cmTrend) || 0,
        ctMin: Number(pc.ctMin) || 0,
        ctTrend: Number(pc.ctTrend) || 0,
        ebMin: Number(pc.cmMin) || 0,
        ebTrend: Number(pc.ebTrend || pc.cmTrend) || 0,
        marketAvgEur: resolvedPrice,
        price: resolvedPrice,
        ...(item.priceSource ? { priceSource: item.priceSource } : {}),
        blueprintId: item.externalIds?.cardtraderBlueprintId || null,
        imageUrl: item.imageUrl || '',
        imageUrlLarge: item.imageUrlLarge || item.imageUrl || '',
        updatedAt: item.updatedAt || new Date().toISOString()
      };
    });
  }

  /**
   * Ricerca Avanzata per criteri stile Scryfall sul compartimento attivo (Sezione 4)
   */
  searchConceptsAdvanced({ gameId = 'yugioh', query = '', attribute = '', cardCategory = '', ownedOnly = false }) {
    const q = String(query || '').trim().toLowerCase();
    const ownedConcepts = new Set(
      Object.values(this.data.inventory)
        .filter((i) => i.gameId === gameId && i.quantity > 0)
        .map((i) => i.conceptId)
    );

    return Object.values(this.data.concepts)
      .filter((c) => {
        if (c.gameId !== gameId) return false;
        if (ownedOnly && !ownedConcepts.has(c.conceptId)) return false;
        if (attribute && String(c.attribute || '').toUpperCase() !== attribute.toUpperCase()) return false;
        if (cardCategory && !String(c.cardType || '').toLowerCase().includes(cardCategory.toLowerCase())) {
          return false;
        }
        if (!q) return true;
        const itName = c.localizedNames?.it || '';
        return (
          c.canonicalName.toLowerCase().includes(q) ||
          itName.toLowerCase().includes(q) ||
          String(c.oracleText || '').toLowerCase().includes(q) ||
          String(c.archetype || '').toLowerCase().includes(q)
        );
      })
      .map((c) => {
        const cVariants = Object.values(this.data.variants).filter((v) => v.conceptId === c.conceptId);
        const minMarketPrice = cVariants.reduce((minP, v) => {
          const p = Number(v.priceCache?.cmTrend || v.priceCache?.ctTrend || 0);
          return p > 0 && (minP === 0 || p < minP) ? p : minP;
        }, 0);
        const totalOwnedQty = Object.values(this.data.inventory)
          .filter((i) => i.conceptId === c.conceptId)
          .reduce((s, i) => s + i.quantity, 0);

        return {
          ...c,
          ownedQuantity: totalOwnedQty,
          variantsCount: cVariants.length,
          lowestPriceEur: minMarketPrice
        };
      });
  }

  /**
   * Mappe aggregate per Gap Analysis (Collezione -> Mazzo)
   * Indicizza il possesso e il prezzo minimo per `conceptId` canonico ed espone
   * gli indici deterministici `{ byPasscode, byNormalizedCanonical, byNormalizedAlias }`.
   */
  getConceptMapsForGapAnalysis(gameId = 'yugioh') {
    const ownedByConceptId = new Map();
    const lowestPriceByConceptId = new Map();
    const byPasscode = new Map();
    const byNormalizedCanonical = new Map();
    const byNormalizedAlias = new Map();

    // Retrocompatibilità: mappe indicizzate per canonicalKey
    const ownedConceptQtyMap = new Map();
    const lowestPriceMap = new Map();
    const assignmentsByConceptId = new Map();
    const assignmentsByNormalizedCanonical = new Map();

    const mergeDeckAssign = (map, key, assignments) => {
      if (!key || !Array.isArray(assignments) || assignments.length === 0) return;
      const list = map.get(key) || [];
      for (const a of assignments) {
        const existing = list.find((x) => x.deckName.toLowerCase() === a.deckName.toLowerCase());
        if (existing) existing.qty += a.qty;
        else list.push({ deckName: a.deckName, qty: a.qty });
      }
      map.set(key, list);
    };

    // 1. Indice di risoluzione deterministico costruito dai CardConcept del compartimento
    for (const concept of Object.values(this.data.concepts)) {
      if (concept.gameId !== gameId) continue;
      const cid = concept.conceptId;

      const pc = normalizePasscode(concept.passcode);
      if (pc && !byPasscode.has(pc)) {
        byPasscode.set(pc, cid);
      }

      const cKey = normalizeConceptKey(concept.canonicalName);
      if (cKey && !byNormalizedCanonical.has(cKey)) {
        byNormalizedCanonical.set(cKey, cid);
      }

      for (const alias of Object.values(concept.localizedNames || {})) {
        const aKey = normalizeConceptKey(alias);
        if (aKey && !byNormalizedAlias.has(aKey)) {
          byNormalizedAlias.set(aKey, cid);
        }
      }
    }

    // 2. Aggregazione quantità possedute per conceptId (tutte le varianti/rarità/lingue sommate una sola volta)
    for (const inv of Object.values(this.data.inventory)) {
      if (inv.gameId !== gameId || inv.quantity <= 0) continue;
      const concept = this.data.concepts[inv.conceptId];
      if (!concept) continue;

      const cid = concept.conceptId;
      ownedByConceptId.set(cid, (ownedByConceptId.get(cid) || 0) + inv.quantity);

      const cKey = normalizeConceptKey(concept.canonicalName);
      if (cKey) {
        ownedConceptQtyMap.set(cKey, (ownedConceptQtyMap.get(cKey) || 0) + inv.quantity);
      }
      const normAssign = this.normalizeDeckAssignments(inv.deckAssignments, inv.quantity);
      if (normAssign.length > 0) {
        mergeDeckAssign(assignmentsByConceptId, cid, normAssign);
        if (cKey) mergeDeckAssign(assignmentsByNormalizedCanonical, cKey, normAssign);
      }
    }

    // 3. Prezzo minimo di mercato sullo stesso conceptId
    for (const v of Object.values(this.data.variants)) {
      if (v.gameId !== gameId) continue;
      const concept = this.data.concepts[v.conceptId];
      if (!concept) continue;

      const cid = concept.conceptId;
      const p = Number(v.priceCache?.cmMin || v.priceCache?.cmTrend || v.priceCache?.ctMin || 0);
      if (p > 0) {
        if (!lowestPriceByConceptId.has(cid) || p < lowestPriceByConceptId.get(cid)) {
          lowestPriceByConceptId.set(cid, p);
        }
        const cKey = normalizeConceptKey(concept.canonicalName);
        if (cKey && (!lowestPriceMap.has(cKey) || p < lowestPriceMap.get(cKey))) {
          lowestPriceMap.set(cKey, p);
        }
      }
    }

    return {
      ownedByConceptId,
      lowestPriceByConceptId,
      assignmentsByConceptId,
      assignmentsByNormalizedCanonical,
      index: {
        byPasscode,
        byNormalizedCanonical,
        byNormalizedAlias
      },
      ownedConceptQtyMap,
      lowestPriceMap
    };
  }

  /**
   * Verifica se una specifica variante è già presente in UserInventory (per pre-selezione rapida in conferma)
   */
  isVariantOwned(variantId) {
    return Object.values(this.data.inventory).some(
      (inv) => inv.variantId === variantId && inv.quantity > 0
    );
  }

  /**
   * SEZIONE 6 — LOGICA DI QUERY A 3 LIVELLI SUL DATABASE LOCALE:
   * - Livello 1: game_id + set_code + collector_number (match diretto sullo slot)
   * - Livello 2: game_id + fuzzy_name + num_x + printed_total_y (frazione X/Y senza codice set)
   * - Livello 3: game_id + fuzzy_name [+ hp / passcode] (fallback storico o footer illeggibile)
   */
  querySlotsThreeLevels({ gameId, setCode, collectorNumber, totalY, ocrName, passcode, hp }) {
    const cleanNum = (s) => String(s || '').toUpperCase().replace(/^0+(\d)/, '$1').trim();
    const normName = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

    const targetSet = String(setCode || '').toUpperCase().trim();
    const targetNum = cleanNum(collectorNumber);
    const targetTotalY = totalY ? Number(String(totalY).replace(/\D/g, '')) : null;
    const qName = normName(ocrName);

    const buildSlotEntry = (slot) => {
      const setObj = this.data.sets[slot.setId] || {};
      const concept = this.data.concepts[slot.conceptId] || {};
      const variants = Object.values(this.data.variants)
        .filter((v) => v.slotId === slot.slotId)
        .map((v) => ({
          ...v,
          ownedInArchive: this.isVariantOwned(v.variantId)
        }));
      return {
        slotId: slot.slotId,
        setId: slot.setId,
        setCode: slot.setCode,
        setName: setObj.setName || slot.setName,
        printedTotal: setObj.printedTotal || null,
        iconUrl: setObj.iconUrl || '',
        collectorNumber: slot.collectorNumber,
        concept,
        variants
      };
    };

    // LIVELLO 1: Codice Set + Numero Collettore noti
    if (targetSet && targetNum) {
      const l1Slots = Object.values(this.data.expansionSlots).filter(
        (s) =>
          s.gameId === gameId &&
          s.setCode.toUpperCase() === targetSet &&
          cleanNum(s.collectorNumber) === targetNum
      );
      if (l1Slots.length > 0) {
        return { level: 1, slots: l1Slots.map(buildSlotEntry) };
      }
    }

    // Helper fuzzy similarity
    const nameSimilarity = (concept) => {
      if (passcode && concept.passcode && String(concept.passcode) === String(passcode)) return 1.0;
      if (!qName) return 0;
      const candidates = [
        concept.canonicalName,
        ...Object.values(concept.localizedNames || {})
      ].map(normName).filter(Boolean);
      let best = 0;
      for (const c of candidates) {
        if (c === qName) return 1.0;
        if (c.includes(qName) || qName.includes(c)) {
          const ratio = Math.min(c.length, qName.length) / Math.max(c.length, qName.length);
          best = Math.max(best, 0.72 + ratio * 0.25);
        }
      }
      return best;
    };

    // LIVELLO 2: Nome localizzato + Frazione X/Y (senza codice set)
    if (targetNum && targetTotalY && qName) {
      const l2Candidates = [];
      for (const slot of Object.values(this.data.expansionSlots)) {
        if (slot.gameId !== gameId) continue;
        if (cleanNum(slot.collectorNumber) !== targetNum) continue;
        const setObj = this.data.sets[slot.setId] || {};
        if (setObj.printedTotal && Number(setObj.printedTotal) !== targetTotalY) continue;
        const concept = this.data.concepts[slot.conceptId];
        if (!concept) continue;
        const sim = nameSimilarity(concept);
        if (sim >= 0.6) {
          l2Candidates.push({ sim, slot });
        }
      }
      l2Candidates.sort((a, b) => b.sim - a.sim);
      if (l2Candidates.length > 0) {
        return { level: 2, slots: l2Candidates.slice(0, 5).map((x) => buildSlotEntry(x.slot)) };
      }
    }

    // LIVELLO 3: Solo Nome (+ filtro Passcode o HP per Pokémon)
    if (qName || passcode) {
      const l3Candidates = [];
      for (const slot of Object.values(this.data.expansionSlots)) {
        if (slot.gameId !== gameId) continue;
        const concept = this.data.concepts[slot.conceptId];
        if (!concept) continue;
        if (hp && concept.hp && Number(concept.hp) !== Number(hp)) continue;
        const sim = nameSimilarity(concept);
        if (sim >= 0.65) {
          l3Candidates.push({ sim, slot });
        }
      }
      l3Candidates.sort((a, b) => b.sim - a.sim);
      if (l3Candidates.length > 0) {
        return { level: 3, slots: l3Candidates.slice(0, 20).map((x) => buildSlotEntry(x.slot)) };
      }
    }

    return { level: 0, slots: [] };
  }
}

module.exports = {
  FourLevelCatalogStore,
  inferFinishFromRarity,
  normalizeCanonicalFinish,
  normalizeCanonicalGameId,
  normalizeCanonicalLanguage,
  isRiftboundFoilOnlyRarity,
  buildCanonicalVariantId,
  buildCanonicalInventoryId
};
