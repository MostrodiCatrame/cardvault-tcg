/**
 * MTG Commander Meta & Deck Routes (/api/mtg/*)
 * Pure Node HTTP router mounted in server.js.
 */

const mtgDeckEngine = require('./tcg_architecture/mtg_deck_engine');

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

async function getMtgInventory(ctx) {
  if (typeof ctx.getScannerStore !== 'function') return [];
  const store = await ctx.getScannerStore(ctx);
  return store ? store.getEnrichedInventory('mtg') : [];
}

async function handleMtgRequest(req, res, ctx) {
  const parsedUrl = new URL(req.url, `http://localhost:${ctx.PORT || 3000}`);
  const urlPath = parsedUrl.pathname;
  if (!urlPath.startsWith('/api/mtg/')) {
    return false;
  }

  try {
    // POST /api/mtg/meta/commander
    if (urlPath === '/api/mtg/meta/commander' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const commanderName = String(body.commander || body.name || '').trim();
      if (!commanderName) {
        return sendJson(res, 400, { ok: false, error: 'Nome commander obbligatorio' });
      }
      const inventoryItems = await getMtgInventory(ctx);
      const analysis = await mtgDeckEngine.analyzeMtgCommander({
        commanderName,
        inventoryItems,
        includeScryfallPrices: body.includePrices !== false
      });
      return sendJson(res, 200, { ok: true, ...analysis });
    }

    // GET /api/mtg/meta/buildable
    if (urlPath === '/api/mtg/meta/buildable' && req.method === 'GET') {
      const limit = Math.min(20, Math.max(1, parseInt(parsedUrl.searchParams.get('limit'), 10) || 15));
      const inventoryItems = await getMtgInventory(ctx);
      const commanders = await mtgDeckEngine.rankBuildableCommandersFromInventory(inventoryItems, { limit });
      return sendJson(res, 200, {
        ok: true,
        count: commanders.length,
        commanders
      });
    }

    // POST /api/mtg/decks/import-text
    if (urlPath === '/api/mtg/decks/import-text' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const rawText = String(body.text || body.rawText || '');
      if (!rawText.trim()) {
        return sendJson(res, 400, { ok: false, error: 'Testo decklist vuoto' });
      }
      const inventoryItems = await getMtgInventory(ctx);
      const imported = await mtgDeckEngine.importMtgDeckText(rawText, inventoryItems);
      return sendJson(res, 200, { ok: true, ...imported });
    }

    return sendJson(res, 404, { ok: false, error: 'Rotta MTG non trovata' });
  } catch (err) {
    console.error('[MtgRoutes] Error:', err);
    return sendJson(res, 500, { ok: false, error: err?.message || 'Errore interno MTG' });
  }
}

module.exports = { handleMtgRequest };
