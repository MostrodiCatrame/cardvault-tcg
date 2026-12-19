/**
 * Riftbound Deck & Meta Routes (/api/riftbound/*)
 * Pure Node HTTP router mounted in server.js.
 */

const crypto = require('crypto');
const dbClient = require('./db/client');
const riftboundDotggService = require('./tcg_architecture/riftbound_dotgg_service');
const riftboundDeckEngine = require('./tcg_architecture/riftbound_deck_engine');

let tableInitialized = false;
const memDecksFallback = new Map();

function sendJson(res, statusCode, payload) {
  if (res.headersSent) return;
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req, maxBytes = 5 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      raw += chunk;
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

async function ensureRiftboundDecksTable() {
  if (tableInitialized) return true;
  try {
    const client = dbClient.getClient();
    if (!client) return false;
    await client.execute(
      'CREATE TABLE IF NOT EXISTS riftbound_decks (id TEXT PRIMARY KEY, payload TEXT, updated_at TEXT)'
    );
    tableInitialized = true;
    return true;
  } catch (err) {
    console.warn('[Riftbound] Turso table init fallback to memory:', err?.message || err);
    return false;
  }
}

async function listSavedDecks() {
  const hasDb = await ensureRiftboundDecksTable();
  if (!hasDb) {
    return Array.from(memDecksFallback.values()).sort((a, b) =>
      String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
    );
  }
  const client = dbClient.getClient();
  const rs = await client.execute('SELECT id, payload, updated_at FROM riftbound_decks ORDER BY updated_at DESC');
  return (rs.rows || []).map((row) => {
    try {
      const parsed = JSON.parse(String(row.payload || '{}'));
      return { id: String(row.id), ...parsed, updatedAt: String(row.updated_at || parsed.updatedAt || '') };
    } catch (_) {
      return { id: String(row.id), updatedAt: String(row.updated_at || '') };
    }
  });
}

async function getSavedDeckById(id) {
  const hasDb = await ensureRiftboundDecksTable();
  if (!hasDb) {
    return memDecksFallback.get(id) || null;
  }
  const client = dbClient.getClient();
  const rs = await client.execute({
    sql: 'SELECT id, payload, updated_at FROM riftbound_decks WHERE id = ? LIMIT 1',
    args: [id]
  });
  const row = rs.rows?.[0];
  if (!row) return null;
  try {
    const parsed = JSON.parse(String(row.payload || '{}'));
    return { id: String(row.id), ...parsed, updatedAt: String(row.updated_at || parsed.updatedAt || '') };
  } catch (_) {
    return { id: String(row.id), updatedAt: String(row.updated_at || '') };
  }
}

async function upsertSavedDeck(id, deckObj) {
  const nowIso = new Date().toISOString();
  const record = { ...deckObj, id, updatedAt: nowIso };
  const hasDb = await ensureRiftboundDecksTable();
  if (!hasDb) {
    memDecksFallback.set(id, record);
    return record;
  }
  const client = dbClient.getClient();
  await client.execute({
    sql: 'INSERT INTO riftbound_decks (id, payload, updated_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at',
    args: [id, JSON.stringify(record), nowIso]
  });
  return record;
}

async function deleteSavedDeck(id) {
  const hasDb = await ensureRiftboundDecksTable();
  if (!hasDb) {
    return memDecksFallback.delete(id);
  }
  const client = dbClient.getClient();
  const rs = await client.execute({
    sql: 'DELETE FROM riftbound_decks WHERE id = ?',
    args: [id]
  });
  return (rs.rowsAffected || 0) > 0;
}

async function getRiftboundInventory(ctx) {
  if (typeof ctx.getScannerStore !== 'function') return [];
  const store = await ctx.getScannerStore(ctx);
  return store ? store.getEnrichedInventory('riftbound') : [];
}

function buildOwnedMapForLegends(inventoryItems, catalog) {
  const ownedMap = new Map();
  for (const item of inventoryItems || []) {
    const qty = Number(item.quantity) || 0;
    if (qty <= 0) continue;
    const card = riftboundDotggService.findCardByInventoryItem(item, catalog);
    if (card) {
      ownedMap.set(card.id.toUpperCase(), (ownedMap.get(card.id.toUpperCase()) || 0) + qty);
    }
  }
  return ownedMap;
}

async function handleRiftboundRequest(req, res, ctx) {
  const parsedUrl = new URL(req.url, `http://localhost:${ctx.PORT || 3000}`);
  const urlPath = parsedUrl.pathname;
  if (!urlPath.startsWith('/api/riftbound/')) {
    return false;
  }

  try {
    // GET /api/riftbound/meta/legends
    if (urlPath === '/api/riftbound/meta/legends' && req.method === 'GET') {
      const [catalog, metaDecks, inventoryItems] = await Promise.all([
        riftboundDotggService.getCatalog(),
        riftboundDotggService.getMetaDecks({ pages: 2 }),
        getRiftboundInventory(ctx)
      ]);
      const ownedByCardId = buildOwnedMapForLegends(inventoryItems, catalog);

      const matchedDecks = metaDecks.map((md) =>
        riftboundDeckEngine.matchInventoryToRiftboundDeck({ metaDeck: md, catalog, inventoryItems })
      );

      const legends = (catalog.legends || []).map((leg) => {
        const legIdUp = leg.id.toUpperCase();
        const decksForLegend = matchedDecks.filter(
          (d) => String(d.legendId || '').toUpperCase() === legIdUp
        );
        const bestCompletionPct = decksForLegend.reduce(
          (max, d) => (d.completionPct > max ? d.completionPct : max),
          0
        );
        const priceInfo = riftboundDotggService.extractRiftboundPriceByFinish(leg, 'nonfoil');
        return {
          id: leg.id,
          slug: leg.slug,
          name: leg.name,
          domains: leg.domains,
          tags: leg.tags,
          keywords: leg.keywords,
          imageUrl: leg.imageUrl,
          unitPriceEur: priceInfo.unitPrice,
          owned: (ownedByCardId.get(legIdUp) || 0) > 0,
          ownedQty: ownedByCardId.get(legIdUp) || 0,
          metaDeckCount: decksForLegend.length,
          bestCompletionPct
        };
      });

      legends.sort(
        (a, b) =>
          b.bestCompletionPct - a.bestCompletionPct ||
          Number(b.owned) - Number(a.owned) ||
          b.metaDeckCount - a.metaDeckCount ||
          a.name.localeCompare(b.name)
      );

      return sendJson(res, 200, {
        ok: true,
        sourceAttribution: 'DotGG (riftbound.gg)',
        count: legends.length,
        legends
      });
    }

    // GET /api/riftbound/meta/decks
    if (urlPath === '/api/riftbound/meta/decks' && req.method === 'GET') {
      const legendFilter = String(parsedUrl.searchParams.get('legend') || '').trim().toLowerCase();
      const tournamentOnly = parsedUrl.searchParams.get('tournamentOnly') === 'true' || parsedUrl.searchParams.get('tournamentOnly') === '1';
      const minOwnedPct = Math.max(0, Number(parsedUrl.searchParams.get('minOwnedPct') || 0));
      const sortBy = String(parsedUrl.searchParams.get('sort') || 'owned').toLowerCase();

      const [catalog, metaDecks, inventoryItems] = await Promise.all([
        riftboundDotggService.getCatalog(),
        riftboundDotggService.getMetaDecks({ pages: 2 }),
        getRiftboundInventory(ctx)
      ]);

      let results = metaDecks.map((md) => {
        const matched = riftboundDeckEngine.matchInventoryToRiftboundDeck({
          metaDeck: md,
          catalog,
          inventoryItems
        });
        // Omit full partitioned payload in list view for lighter response
        const { partitioned, ...summary } = matched;
        return summary;
      });

      if (legendFilter) {
        results = results.filter(
          (d) =>
            String(d.legendId || '').toLowerCase() === legendFilter ||
            String(d.legendName || '').toLowerCase().includes(legendFilter)
        );
      }
      if (tournamentOnly) {
        results = results.filter((d) => d.isTournament);
      }
      if (minOwnedPct > 0) {
        results = results.filter((d) => d.completionPct >= minOwnedPct);
      }

      if (sortBy === 'views') {
        results.sort((a, b) => b.views - a.views || b.completionPct - a.completionPct);
      } else if (sortBy === 'recent') {
        results.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
      } else {
        results.sort((a, b) => b.completionPct - a.completionPct || a.missingCostEur - b.missingCostEur || b.views - a.views);
      }

      return sendJson(res, 200, {
        ok: true,
        sourceAttribution: 'DotGG (riftbound.gg)',
        count: results.length,
        decks: results
      });
    }

    // GET /api/riftbound/meta/decks/:id
    if (urlPath.startsWith('/api/riftbound/meta/decks/') && req.method === 'GET') {
      const deckId = decodeURIComponent(urlPath.slice('/api/riftbound/meta/decks/'.length)).trim();
      const [catalog, metaDecks, inventoryItems] = await Promise.all([
        riftboundDotggService.getCatalog(),
        riftboundDotggService.getMetaDecks({ pages: 2 }),
        getRiftboundInventory(ctx)
      ]);

      const found = metaDecks.find(
        (d) =>
          String(d.slug || '') === deckId ||
          String(d.fingerprint || '') === deckId ||
          String(d.name || '') === deckId
      );
      if (!found) {
        return sendJson(res, 404, { ok: false, error: 'Meta deck Riftbound non trovato' });
      }

      const detail = riftboundDeckEngine.matchInventoryToRiftboundDeck({
        metaDeck: found,
        catalog,
        inventoryItems
      });

      return sendJson(res, 200, {
        ok: true,
        deck: detail,
        recommendedRuneRatio: detail.validation?.recommendedRuneRatio || {}
      });
    }

    // GET /api/riftbound/cards/search
    if (urlPath === '/api/riftbound/cards/search' && req.method === 'GET') {
      const q = String(parsedUrl.searchParams.get('q') || '').trim().toLowerCase();
      const domainsParam = String(parsedUrl.searchParams.get('domains') || '').trim().toLowerCase();
      const typeParam = String(parsedUrl.searchParams.get('type') || '').trim().toLowerCase();
      const rarityParam = String(parsedUrl.searchParams.get('rarity') || '').trim().toLowerCase();
      const limit = Math.min(100, Math.max(1, parseInt(parsedUrl.searchParams.get('limit'), 10) || 40));

      const domainFilters = domainsParam ? domainsParam.split(',').map((s) => s.trim()).filter(Boolean) : [];
      const catalog = await riftboundDotggService.getCatalog();

      const matches = [];
      for (const card of catalog.cards) {
        if (q) {
          const hay = `${card.id} ${card.name} ${card.effect} ${(card.tags || []).join(' ')}`.toLowerCase();
          if (!hay.includes(q)) continue;
        }
        if (domainFilters.length > 0) {
          const cardDomains = (card.domains || []).map((d) => d.toLowerCase());
          if (!domainFilters.some((df) => cardDomains.includes(df))) continue;
        }
        if (typeParam) {
          const types = (card.type || []).map((t) => t.toLowerCase());
          if (!types.some((t) => t.includes(typeParam)) && !String(card.supertype || '').toLowerCase().includes(typeParam)) {
            continue;
          }
        }
        if (rarityParam && String(card.rarity || '').toLowerCase() !== rarityParam) {
          continue;
        }
        const priceInfo = riftboundDotggService.extractRiftboundPriceByFinish(card, 'nonfoil');
        matches.push({
          ...card,
          unitPriceEur: priceInfo.unitPrice
        });
        if (matches.length >= limit) break;
      }

      return sendJson(res, 200, { ok: true, count: matches.length, cards: matches });
    }

    // POST /api/riftbound/decks/analyze
    if (urlPath === '/api/riftbound/decks/analyze' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const catalog = await riftboundDotggService.getCatalog();
      const inventoryItems = await getRiftboundInventory(ctx);

      let partitioned = body.partitioned;
      if (!partitioned && body.deck) {
        partitioned = riftboundDeckEngine.partitionDotggDeck(body, catalog);
      }
      if (!partitioned) {
        return sendJson(res, 400, { ok: false, error: 'Fornisci partitioned o deck' });
      }
      const validation = riftboundDeckEngine.validateRiftboundDeck(partitioned);
      const metaLike = {
        name: body.name || 'Custom Deck',
        leader: partitioned.legend?.[0]?.cardId || body.leader || '',
        deck: {}
      };
      for (const zone of ['chosenChampion', 'mainboard', 'runes', 'battlefields']) {
        for (const entry of partitioned[zone] || []) {
          if (entry.cardId) {
            metaLike.deck[entry.cardId] = (metaLike.deck[entry.cardId] || 0) + (Number(entry.qty) || 1);
          }
        }
      }
      const matched = riftboundDeckEngine.matchInventoryToRiftboundDeck({
        metaDeck: metaLike,
        catalog,
        inventoryItems
      });

      return sendJson(res, 200, {
        ok: true,
        validation,
        completionPct: matched.completionPct,
        ownedCount: matched.ownedCount,
        requiredCount: matched.requiredCount,
        ownedCards: matched.ownedCards,
        missingCards: matched.missingCards,
        missingCostEur: matched.missingCostEur
      });
    }

    // POST /api/riftbound/decks/suggest
    if (urlPath === '/api/riftbound/decks/suggest' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const [catalog, metaDecks, inventoryItems] = await Promise.all([
        riftboundDotggService.getCatalog(),
        riftboundDotggService.getMetaDecks({ pages: 2 }),
        getRiftboundInventory(ctx)
      ]);
      const legendCard = riftboundDeckEngine.resolveCardFromCatalog(body.legendId || body.legendName, catalog);
      if (!legendCard) {
        return sendJson(res, 404, { ok: false, error: 'Legend non trovata nel catalogo DotGG' });
      }
      const suggestions = riftboundDeckEngine.suggestRiftboundCardsForLegend({
        legendCard,
        catalog,
        inventoryItems,
        metaDecks,
        existingCardIds: Array.isArray(body.existingCardIds) ? body.existingCardIds : [],
        mode: body.mode || 'all'
      });

      return sendJson(res, 200, {
        ok: true,
        legend: {
          id: legendCard.id,
          name: legendCard.name,
          domains: legendCard.domains,
          imageUrl: legendCard.imageUrl
        },
        suggestions
      });
    }

    // POST /api/riftbound/decks/import-text
    if (urlPath === '/api/riftbound/decks/import-text' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const rawText = String(body.text || body.rawText || '');
      if (!rawText.trim()) {
        return sendJson(res, 400, { ok: false, error: 'Testo decklist vuoto' });
      }
      const catalog = await riftboundDotggService.getCatalog();
      const parsed = riftboundDeckEngine.parseRiftboundDeckText(rawText, catalog);
      return sendJson(res, 200, { ok: true, ...parsed });
    }

    // CRUD /api/riftbound/decks(/:id)
    if (urlPath === '/api/riftbound/decks' && req.method === 'GET') {
      const decks = await listSavedDecks();
      return sendJson(res, 200, { ok: true, decks });
    }

    if (urlPath === '/api/riftbound/decks' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const id = String(body.id || '').trim() || `rb_${crypto.randomBytes(6).toString('hex')}`;
      const saved = await upsertSavedDeck(id, body);
      return sendJson(res, 201, { ok: true, deck: saved });
    }

    if (urlPath.startsWith('/api/riftbound/decks/')) {
      const id = decodeURIComponent(urlPath.slice('/api/riftbound/decks/'.length)).trim();
      if (req.method === 'GET') {
        const deck = await getSavedDeckById(id);
        if (!deck) return sendJson(res, 404, { ok: false, error: 'Deck non trovato' });
        return sendJson(res, 200, { ok: true, deck });
      }
      if (req.method === 'PUT') {
        const body = await readJsonBody(req);
        const saved = await upsertSavedDeck(id, body);
        return sendJson(res, 200, { ok: true, deck: saved });
      }
      if (req.method === 'DELETE') {
        const deleted = await deleteSavedDeck(id);
        return sendJson(res, 200, { ok: true, deleted });
      }
    }

    return sendJson(res, 404, { ok: false, error: 'Rotta Riftbound non trovata' });
  } catch (err) {
    console.error('[RiftboundRoutes] Error:', err);
    return sendJson(res, 500, { ok: false, error: err?.message || 'Errore interno Riftbound' });
  }
}

module.exports = { handleRiftboundRequest };
