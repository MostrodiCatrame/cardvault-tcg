/**
 * Repository e Cache in memoria + Turso (app_kv) per Decklist Meta TCG
 * - Carica il dataset locale strutturato (seed statico dal repo: `meta_decks_<gameId>.json`).
 * - Gestisce cache in memoria con TTL e persistenza opzionale su Turso (`app_kv`) senza scrivere file su disco.
 */

const fs = require('fs');
const path = require('path');
const dbClient = require('../db/client');

const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000; // 6 ore

class MetaDeckRepository {
  constructor(options = {}) {
    this.baseDir = options.baseDir || __dirname;
    this.ttlMs = Number(options.ttlMs) > 0 ? Number(options.ttlMs) : DEFAULT_TTL_MS;
    this.remoteFetcher = typeof options.remoteFetcher === 'function' ? options.remoteFetcher : null;
    this.cache = new Map(); // gameId -> { decks, updatedAt, source, loadedAtMs, refreshing }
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
   * Restituisce le decklist per il gameId richiesto (filtrabili per format) con metadati di cache.
   */
  getDecks(gameId = 'yugioh', options = {}) {
    const gId = String(gameId || 'yugioh').toLowerCase();
    const { format = '', forceReload = false } = options || {};

    let entry = this.cache.get(gId);
    if (!entry || forceReload) {
      entry = this.loadSeed(gId);
      this.cache.set(gId, entry);
    } else if (Date.now() - entry.loadedAtMs > this.ttlMs) {
      entry.loadedAtMs = Date.now();
      this.triggerAsyncRefresh(gId);
    }

    const normFormat = String(format || '').trim().toLowerCase();
    const filteredDecks = normFormat && normFormat !== 'all'
      ? entry.decks.filter((d) => String(d.format || '').trim().toLowerCase() === normFormat)
      : entry.decks;

    return {
      gameId: gId,
      decks: filteredDecks,
      decksAnalyzed: filteredDecks.length,
      updatedAt: entry.updatedAt,
      source: entry.source
    };
  }
}

const defaultRepository = new MetaDeckRepository();

module.exports = {
  MetaDeckRepository,
  defaultRepository,
  hydrateFromDb: (gameId) => defaultRepository.hydrateFromDb(gameId),
  getDecks: (gameId, options) => defaultRepository.getDecks(gameId, options)
};
