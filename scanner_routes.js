/**
 * HTTP Routes per Architettura Multi-TCG v2 (Nucleo Condiviso + Compartimenti Stagni + 4 Livelli + Sinergie PMI)
 * Rotte servite:
 *   - GET  /api/scanner/status
 *   - POST /api/scanner/set-gemini-key
 *   - POST /api/scanner/analyze          (Pipeline 3 Bande A/B/C senza Grading!)
 *   - POST /api/scanner/lookup-code      (Lookup/Disambiguazione manuale da codice/nome)
 *   - POST /api/scanner/confirm-variant  (Conferma o Annulla (+1 / -1) in UserInventory + salvataggio ROI + badge Set%)
 *   - GET  /api/arch/workspaces          (Lista compartimenti stagni registrati + Feature Flags + KPI Globali)
 *   - GET  /api/arch/inventory           (Inventario 4° livello filtrato per gameId)
 *   - GET  /api/arch/expansions          (UserExpansionProgress: Base, Full, Master, Playset + costo residuo)
 *   - GET  /api/arch/binder              (Binder View 3x3 + idratazione completa slot espansione + Want List)
 *   - GET  /api/arch/search              (Ricerca avanzata multi-criterio stile Scryfall)
 *   - GET  /api/arch/synergies           (Motore statistico co-occorrenza PMI / Lift su decklist reali)
 *   - GET  /api/arch/gap-analysis        (Killer Feature: Collezione -> Mazzo Meta + costo mancanti)
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { URL } = require('url');
const dbClient = require('./db/client');
const {
  GEMINI_MODEL,
  extractCardIdentityAndRoi,
  parseMultiRoiByGame,
  resolveCandidatesAndConfidenceBand
} = require('./scanner_engine');
const { registry } = require('./tcg_architecture/contracts_and_registry');
const { FourLevelCatalogStore } = require('./tcg_architecture/four_level_store');
const {
  computeStatisticalSynergies,
  runDeckGapAnalysis
} = require('./tcg_architecture/meta_synergy_engine');
const metaDeckRepository = require('./tcg_architecture/meta_deck_repository');

let sharedCatalogStore = null;
let runtimeGeminiApiKey = '';
let geminiKeyHydrated = false;

async function getStore(ctx) {
  if (!sharedCatalogStore) {
    sharedCatalogStore = new FourLevelCatalogStore(ctx.ROOT_DIR);
  }
  await sharedCatalogStore.ensureLoaded(ctx.getStoredPortfolio);
  return sharedCatalogStore;
}

async function hydrateGeminiKeyFromDb() {
  if (geminiKeyHydrated) return;
  geminiKeyHydrated = true;
  if (process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim()) return;
  try {
    const saved = await dbClient.getKv('gemini_api_key');
    if (typeof saved === 'string' && saved.trim()) {
      runtimeGeminiApiKey = saved.trim();
    }
  } catch (e) {}
}

function getLanIpAddresses() {
  const nets = os.networkInterfaces();
  const ips = [];
  for (const name of Object.keys(nets)) {
    // Esclude adattatori virtuali WSL / Hyper-V / Docker per evitare QR Expo irraggiungibili da Android!
    if (/wsl|hyper-v|vethernet|virtual|docker/i.test(name)) continue;
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        ips.push({ interface: name, address: net.address });
      }
    }
  }
  return ips;
}

function readJsonBody(req, maxBytes = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let body = '';
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Payload immagine superiore a 25MB'));
        req.destroy();
        return;
      }
      body += chunk;
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (e) {
        reject(new Error('JSON non valido'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

/**
 * Sincronizza una modifica di UserInventory anche con il portfolio su Turso
 * per mantenere allineata la dashboard desktop esistente.
 */
async function syncVariantToLegacyStores(ctx, enrichedVariant, language, deltaQty) {
  try {
    const current = ctx.getStoredPortfolio();
    const cards = Array.isArray(current.cards) ? current.cards : [];
    const wants = Array.isArray(current.wants) ? current.wants : [];

    const matchIdx = cards.findIndex(
      (c) =>
        String(c.code || '').toUpperCase() === String(enrichedVariant.printedCode || '').toUpperCase() &&
        String(c.rarity || '').toLowerCase() === String(enrichedVariant.rarity || '').toLowerCase() &&
        String(c.language || '') === String(language || '')
    );

    if (deltaQty > 0) {
      if (matchIdx >= 0) {
        cards[matchIdx].quantity = (Number(cards[matchIdx].quantity) || 1) + deltaQty;
        cards[matchIdx].updatedAt = new Date().toISOString();
      } else {
        const maxId = cards.reduce((m, c) => Math.max(m, Number(c.id) || 0, Number(c.num) || 0), 0) + 1;
        cards.push({
          id: maxId,
          num: maxId,
          game: enrichedVariant.gameId || 'yugioh',
          name: enrichedVariant.name || enrichedVariant.englishName,
          englishName: enrichedVariant.englishName || enrichedVariant.name,
          expansion: enrichedVariant.expansion || '',
          code: enrichedVariant.printedCode || '',
          rarity: enrichedVariant.rarity || 'Rare',
          edition: enrichedVariant.edition || '1st Edition',
          language: language || 'Italiano (ITA)',
          condition: 'Near Mint',
          quantity: deltaQty,
          cmMin: enrichedVariant.priceCache?.cmMin || 0,
          cmTrend: enrichedVariant.priceCache?.cmTrend || 0,
          ctMin: enrichedVariant.priceCache?.ctMin || 0,
          ctTrend: enrichedVariant.priceCache?.ctTrend || 0,
          ebMin: enrichedVariant.priceCache?.cmMin || 0,
          ebTrend: enrichedVariant.priceCache?.ebTrend || enrichedVariant.priceCache?.cmTrend || 0,
          blueprintId: enrichedVariant.externalIds?.cardtraderBlueprintId || null,
          imageUrl: enrichedVariant.imageUrl || '',
          imageUrlLarge: enrichedVariant.imageUrlLarge || '',
          notes: `Catalogato via Scanner v2 (${enrichedVariant.finish || 'Standard'})`,
          updatedAt: new Date().toISOString()
        });
      }
      const saved = await ctx.saveAllStores(cards, wants, new Date().toLocaleString('it-IT'));
      if (sharedCatalogStore) {
        await sharedCatalogStore.markLegacySynced(0, saved?.lastUpdated, saved?.lastUpdatedIso);
      }
    } else if (deltaQty < 0 && matchIdx >= 0) {
      const nextQ = (Number(cards[matchIdx].quantity) || 1) + deltaQty;
      if (nextQ <= 0) {
        cards.splice(matchIdx, 1);
      } else {
        cards[matchIdx].quantity = nextQ;
      }
      const saved = await ctx.saveAllStores(cards, wants, new Date().toLocaleString('it-IT'));
      if (sharedCatalogStore) {
        await sharedCatalogStore.markLegacySynced(0, saved?.lastUpdated, saved?.lastUpdatedIso);
      }
    }
  } catch (e) {
    console.error('[syncVariantToLegacyStores] Errore:', e.message);
  }
}

async function handleScannerRequest(req, res, ctx) {
  const parsedUrl = new URL(req.url, `http://localhost:${ctx.PORT || 3000}`);
  const urlPath = parsedUrl.pathname;

  if (!urlPath.startsWith('/api/scanner') && !urlPath.startsWith('/api/arch')) {
    return false;
  }

  const store = await getStore(ctx);
  await hydrateGeminiKeyFromDb();
  const geminiTokenFile = path.join(ctx.ROOT_DIR, '.gemini_token');

  const getSavedGeminiKey = () => {
    if (process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim()) {
      return process.env.GEMINI_API_KEY.trim();
    }
    if (runtimeGeminiApiKey) return runtimeGeminiApiKey;
    if (fs.existsSync(geminiTokenFile)) {
      try {
        const k = fs.readFileSync(geminiTokenFile, 'utf-8').trim();
        if (k) {
          runtimeGeminiApiKey = k;
          return k;
        }
      } catch (e) {}
    }
    return '';
  };

  const checkWriteAuth = () => {
    if (!ctx.authConfig || !ctx.authConfig.enabled) return true;
    const token = ctx.getBearerToken(req);
    return ctx.verifySessionToken(token);
  };

  // =========================================================
  // A. ENDPOINTS ARCHITETTURA MULTI-TCG (/api/arch/*)
  // =========================================================

  // 1. Lista Workspace Compartimenti Stagni + Dashboard Globale Valore
  if (urlPath === '/api/arch/workspaces' && req.method === 'GET') {
    const allInv = store.getEnrichedInventory(null);
    const totalGlobalValueEur = allInv.reduce(
      (sum, it) => sum + (Number(it.prices?.marketAvgEur || it.prices?.cmTrend || 0) * (it.quantity || 1)),
      0
    );
    const totalGlobalCopies = allInv.reduce((sum, it) => sum + (it.quantity || 1), 0);

    sendJson(res, 200, {
      success: true,
      workspaces: registry.listWorkspaces(),
      globalPortfolio: {
        totalValueEur: Number(totalGlobalValueEur.toFixed(2)),
        totalCopies: totalGlobalCopies,
        distinctVariants: allInv.length
      }
    });
    return true;
  }

  // 2. Inventario 4° Livello del Compartimento Attivo
  if (urlPath === '/api/arch/inventory' && req.method === 'GET') {
    const gameId = parsedUrl.searchParams.get('gameId') || 'yugioh';
    const items = store.getEnrichedInventory(gameId);
    const compartmentValueEur = items.reduce(
      (sum, it) => sum + (Number(it.prices?.marketAvgEur || it.prices?.cmTrend || 0) * (it.quantity || 1)),
      0
    );
    sendJson(res, 200, {
      success: true,
      gameId,
      totalValueEur: Number(compartmentValueEur.toFixed(2)),
      totalCopies: items.reduce((s, i) => s + i.quantity, 0),
      items
    });
    return true;
  }

  // 3. Tracker Espansioni (UserExpansionProgress incrementale)
  if (urlPath === '/api/arch/expansions' && req.method === 'GET') {
    const gameId = parsedUrl.searchParams.get('gameId') || 'yugioh';
    const sets = Object.values(store.data.sets)
      .filter((s) => s.gameId === gameId)
      .map((s) => store.recomputeSetProgress(s.setId))
      .filter(Boolean)
      .sort((a, b) => b.fullSet.owned - a.fullSet.owned);

    sendJson(res, 200, { success: true, gameId, expansions: sets });
    return true;
  }

  // 4. Binder View (3x3) + Idratazione Completa Slot Espansione + Want List Esportabile
  if (urlPath === '/api/arch/binder' && req.method === 'GET') {
    const setId = parsedUrl.searchParams.get('setId');
    const shouldHydrate = parsedUrl.searchParams.get('hydrate') !== '0';
    if (!setId) {
      sendJson(res, 400, { success: false, error: 'Parametro setId mancante' });
      return true;
    }
    if (shouldHydrate) {
      await store.hydrateYugiohExpansionSlots(setId);
    }
    const binder = store.getBinderView(setId);
    if (!binder) {
      sendJson(res, 404, { success: false, error: 'Espansione non trovata' });
      return true;
    }
    sendJson(res, 200, { success: true, ...binder });
    return true;
  }

  // 5. Ricerca Avanzata per Criteri (Sez. 4)
  if (urlPath === '/api/arch/search' && req.method === 'GET') {
    const gameId = parsedUrl.searchParams.get('gameId') || 'yugioh';
    const query = parsedUrl.searchParams.get('query') || '';
    const attribute = parsedUrl.searchParams.get('attribute') || '';
    const cardCategory = parsedUrl.searchParams.get('cardCategory') || '';
    const ownedOnly = parsedUrl.searchParams.get('ownedOnly') === '1';

    const results = store.searchConceptsAdvanced({
      gameId,
      query,
      attribute,
      cardCategory,
      ownedOnly
    });
    sendJson(res, 200, { success: true, count: results.length, results });
    return true;
  }

  // 6. Motore Statistico Sinergie PMI / Lift (Sez. 4)
  if (urlPath === '/api/arch/synergies' && req.method === 'GET') {
    const gameId = parsedUrl.searchParams.get('gameId') || 'yugioh';
    const cardName = parsedUrl.searchParams.get('cardName') || '';
    const format = parsedUrl.searchParams.get('format') || '';
    if (!cardName) {
      sendJson(res, 400, { success: false, error: 'Specifica cardName' });
      return true;
    }
    const dataset = metaDeckRepository.getDecks(gameId, { format });
    const report = computeStatisticalSynergies(cardName, gameId, dataset.decks);
    sendJson(res, 200, {
      success: true,
      ...report,
      decksAnalyzed: dataset.decksAnalyzed,
      updatedAt: dataset.updatedAt
    });
    return true;
  }

  // 7. Killer Feature: Deck Gap Analysis (Collezione -> Mazzo Meta)
  if (urlPath === '/api/arch/gap-analysis' && req.method === 'GET') {
    const gameId = parsedUrl.searchParams.get('gameId') || 'yugioh';
    const minPct = Number(parsedUrl.searchParams.get('minPct') || 0);
    const format = parsedUrl.searchParams.get('format') || '';
    const includeSide = parsedUrl.searchParams.get('includeSide') === '1';

    const dataset = metaDeckRepository.getDecks(gameId, { format });
    const conceptMaps = store.getConceptMapsForGapAnalysis(gameId);
    const decks = runDeckGapAnalysis(
      conceptMaps,
      conceptMaps.lowestPriceByConceptId,
      dataset.decks,
      { gameId, minOwnershipPct: minPct, includeSide }
    );
    sendJson(res, 200, {
      success: true,
      gameId,
      decksAnalyzed: dataset.decksAnalyzed,
      updatedAt: dataset.updatedAt,
      decks
    });
    return true;
  }

  // =========================================================
  // B. ENDPOINTS SCANNER A 3 BANDE (/api/scanner/*)
  // =========================================================

  if (urlPath === '/api/scanner/status' && req.method === 'GET') {
    const savedKey = getSavedGeminiKey();
    sendJson(res, 200, {
      success: true,
      ready: true,
      architectureVersion: '2.0-multi-tcg-no-grading',
      model: GEMINI_MODEL,
      geminiConfigured: !!savedKey,
      geminiKeyMasked: savedKey ? `${savedKey.slice(0, 6)}...${savedKey.slice(-4)}` : null,
      cardTraderConfigured: !!ctx.getCardTraderToken(),
      justTcgConfigured: !!ctx.getJustTcgKey(),
      twoFactorEnabled: !!(ctx.authConfig && ctx.authConfig.enabled),
      lanIps: getLanIpAddresses(),
      port: ctx.PORT
    });
    return true;
  }

  if (urlPath === '/api/scanner/set-gemini-key' && req.method === 'POST') {
    if (!checkWriteAuth()) {
      sendJson(res, 401, { success: false, error: 'Effettua prima il login 2FA per salvare la chiave sul server.' });
      return true;
    }
    try {
      const payload = await readJsonBody(req);
      const apiKey = String(payload.geminiApiKey || '').trim();
      runtimeGeminiApiKey = apiKey;
      await dbClient.setKv('gemini_api_key', apiKey);
      sendJson(res, 200, { success: true, geminiConfigured: !!getSavedGeminiKey() });
    } catch (err) {
      sendJson(res, 400, { success: false, error: err.message });
    }
    return true;
  }

  // Analisi Fotocamera: Identificazione + ROI + Classificazione Banda A / B / C
  if (urlPath === '/api/scanner/analyze' && req.method === 'POST') {
    const t0 = Date.now();
    try {
      const payload = await readJsonBody(req);
      const imageBase64 = payload.imageBase64 || payload.frontBase64;
      const activeGameId = payload.gameId || 'yugioh';

      if (!imageBase64) {
        sendJson(res, 400, { success: false, error: 'Immagine carta mancante.' });
        return true;
      }

      const activeKey = String(payload.geminiApiKey || '').trim() || getSavedGeminiKey();
      if (payload.geminiApiKey && !getSavedGeminiKey()) {
        try {
          runtimeGeminiApiKey = String(payload.geminiApiKey).trim();
          await dbClient.setKv('gemini_api_key', runtimeGeminiApiKey);
        } catch (e) {}
      }

      const tVision0 = Date.now();
      const { extracted, roiSignature } = await extractCardIdentityAndRoi({
        imageBase64,
        activeGameId,
        geminiApiKey: activeKey
      });
      const visionMs = Date.now() - tVision0;

      const tDb0 = Date.now();
      const resolution = await resolveCandidatesAndConfidenceBand({
        extracted,
        roiSignature,
        activeGameId,
        catalogStore: store,
        helpers: {
          fetchYgoProDeck: ctx.fetchYgoProDeck,
          fetchCardTraderPrice: ctx.fetchCardTraderPrice,
          getAllExpansions: ctx.getAllExpansions,
          getExpansionBlueprints: ctx.getExpansionBlueprints
        }
      });
      const dbMs = Date.now() - tDb0;

      // Sezione 1.4 & Sezione 7: mostra il Resoconto di Conferma 1-tap di default
      // (auto-commit silenzioso solo se esplicitamente richiesto dal client)
      let autoCommitted = null;
      if (resolution.confidenceBand === 'A' && payload.allowAutoCommit === true && checkWriteAuth()) {
        const chosen = resolution.candidates[0];
        autoCommitted = store.addOrUpdateInventory({
          variantId: chosen.variantId,
          language: resolution.language,
          deltaQty: 1,
          roiSignature
        });
        await store.flushSave();
        await syncVariantToLegacyStores(ctx, chosen, resolution.language, 1);
      }

      const totalMs = Date.now() - t0;
      sendJson(res, 200, {
        success: true,
        elapsedMs: totalMs,
        timings: { visionMs, dbMs, totalMs },
        extracted,
        ...resolution,
        autoCommitted
      });
    } catch (err) {
      const isMissingKey = String(err.message || '').startsWith('GEMINI_KEY_MISSING');
      const isBusy = /503|congestionat/i.test(String(err.message || ''));
      sendJson(res, isMissingKey ? 400 : isBusy ? 503 : 500, {
        success: false,
        code: isMissingKey ? 'GEMINI_KEY_MISSING' : isBusy ? 'AI_BUSY' : 'SCAN_ERROR',
        error: err.message
      });
    }
    return true;
  }

  // Lookup manuale adattivo (supporta Codice Set, Passcode 8 cifre, Frazione X/Y, HP e Nome!)
  if (urlPath === '/api/scanner/lookup-code' && req.method === 'POST') {
    const t0 = Date.now();
    try {
      const payload = await readJsonBody(req);
      const activeGameId = payload.gameId || 'yugioh';
      const rawCodeStr = String(payload.setCode || payload.code || '').trim();

      const syntheticRawScan = {
        fixedAnchors: {
          printedName: payload.name || '',
          canonicalEnglishName: payload.englishName || payload.name || '',
          nameConfidence: 0.96,
          attributeOrFrame: '',
          passcode8Digit: payload.passcode || (/^\d{8}$/.test(rawCodeStr) ? rawCodeStr : ''),
          hpNumber: Number(payload.hp) || 0
        },
        multiRoiReadings: {
          ygoSetStandard: rawCodeStr,
          ygoSetPendulum: '',
          ygoEditionPre2014: payload.edition || '1st Edition',
          ygoEditionPost2014: '',
          footerModernLeft: rawCodeStr,
          footerSecondary: '',
          footerConfidence: 0.95
        },
        languageIsoGuess: payload.languageIso || 'it',
        observedFinishGuess: payload.rarity || payload.finish || ''
      };

      const extracted = parseMultiRoiByGame(activeGameId, syntheticRawScan);
      if (payload.edition) extracted.edition = payload.edition;

      const resolution = await resolveCandidatesAndConfidenceBand({
        extracted,
        roiSignature: null,
        activeGameId,
        catalogStore: store,
        helpers: {
          fetchYgoProDeck: ctx.fetchYgoProDeck,
          fetchCardTraderPrice: ctx.fetchCardTraderPrice,
          getAllExpansions: ctx.getAllExpansions,
          getExpansionBlueprints: ctx.getExpansionBlueprints
        }
      });

      sendJson(res, 200, {
        success: true,
        elapsedMs: Date.now() - t0,
        extracted,
        ...resolution
      });
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  // Conferma Resoconto 1-Tap (supporta anche toggle 1-tap di Edizione e Lingua!)
  if (urlPath === '/api/scanner/confirm-variant' && req.method === 'POST') {
    if (!checkWriteAuth()) {
      sendJson(res, 401, {
        success: false,
        error: 'Sessione 2FA richiesta per salvare in inventario. Effettua il login nella scheda Config.'
      });
      return true;
    }

    try {
      const payload = await readJsonBody(req);
      const {
        variantId,
        edition,
        language = 'Italiano (ITA)',
        deltaQty = 1,
        roiSignature = null
      } = payload;

      if (!variantId) {
        sendJson(res, 400, { success: false, error: 'variantId mancante' });
        return true;
      }

      let variantObj = store.data.variants[variantId];
      if (!variantObj) {
        sendJson(res, 404, { success: false, error: 'Variante non trovata nel catalogo a 4 livelli' });
        return true;
      }

      // Se l'utente ha cambiato l'edizione con il toggle 1-tap (es. da 1st Edition a Unlimited),
      // genera/allinea la variante corrispondente sullo stesso ExpansionSlot!
      let finalVariantId = variantId;
      if (edition && edition !== variantObj.edition) {
        const concept = store.data.concepts[variantObj.conceptId] || {};
        const slot = store.data.expansionSlots[variantObj.slotId] || {};
        const up = store.upsertCatalogChain({
          game: variantObj.gameId,
          name: concept.localizedNames?.it || concept.canonicalName,
          englishName: concept.canonicalName,
          passcode: concept.passcode,
          hp: concept.hp,
          expansion: slot.setName,
          expansionCode: slot.setCode,
          collectorNumber: slot.collectorNumber,
          code: variantObj.printedCode,
          rarity: variantObj.rarity,
          finish: variantObj.finish,
          edition,
          imageUrl: concept.imageUrl,
          imageUrlLarge: concept.imageUrlLarge,
          blueprintId: variantObj.externalIds?.cardtraderBlueprintId,
          cmMin: variantObj.priceCache?.cmMin || 0,
          cmTrend: variantObj.priceCache?.cmTrend || 0,
          ctMin: variantObj.priceCache?.ctMin || 0,
          ctTrend: variantObj.priceCache?.ctTrend || 0
        });
        variantObj = up.variant;
        finalVariantId = up.variant.variantId;
      }

      const commitRes = store.addOrUpdateInventory({
        variantId: finalVariantId,
        language,
        deltaQty: Number(deltaQty) || 1,
        roiSignature
      });
      await store.flushSave();

      const concept = store.data.concepts[variantObj.conceptId] || {};
      const slot = store.data.expansionSlots[variantObj.slotId] || {};
      await syncVariantToLegacyStores(
        ctx,
        {
          ...variantObj,
          name: concept.localizedNames?.it || concept.canonicalName,
          englishName: concept.canonicalName,
          expansion: slot.setName,
          imageUrl: concept.imageUrl,
          imageUrlLarge: concept.imageUrlLarge
        },
        language,
        Number(deltaQty) || 1
      );

      sendJson(res, 200, {
        success: true,
        ...commitRes
      });
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  // Conferma Cumulativa Raffica (1-Tap su N carte pronte in coda!)
  if (urlPath === '/api/scanner/confirm-batch' && req.method === 'POST') {
    if (!checkWriteAuth()) {
      sendJson(res, 401, {
        success: false,
        error: 'Sessione 2FA richiesta per salvare la raffica in inventario. Effettua il login nella scheda Config.'
      });
      return true;
    }

    try {
      const payload = await readJsonBody(req);
      const items = Array.isArray(payload.items) ? payload.items : [];
      if (items.length === 0) {
        sendJson(res, 400, { success: false, error: 'Nessuna carta nella coda da confermare.' });
        return true;
      }

      let savedCount = 0;
      const results = [];

      for (const entry of items) {
        const {
          variantId,
          edition,
          language = 'Italiano (ITA)',
          deltaQty = 1,
          roiSignature = null
        } = entry || {};
        if (!variantId) continue;

        let variantObj = store.data.variants[variantId];
        if (!variantObj) continue;

        let finalVariantId = variantId;
        if (edition && edition !== variantObj.edition) {
          const concept = store.data.concepts[variantObj.conceptId] || {};
          const slot = store.data.expansionSlots[variantObj.slotId] || {};
          const up = store.upsertCatalogChain({
            game: variantObj.gameId,
            name: concept.localizedNames?.it || concept.canonicalName,
            englishName: concept.canonicalName,
            passcode: concept.passcode,
            hp: concept.hp,
            expansion: slot.setName,
            expansionCode: slot.setCode,
            collectorNumber: slot.collectorNumber,
            code: variantObj.printedCode,
            rarity: variantObj.rarity,
            finish: variantObj.finish,
            edition,
            imageUrl: concept.imageUrl,
            imageUrlLarge: concept.imageUrlLarge,
            blueprintId: variantObj.externalIds?.cardtraderBlueprintId,
            cmMin: variantObj.priceCache?.cmMin || 0,
            cmTrend: variantObj.priceCache?.cmTrend || 0,
            ctMin: variantObj.priceCache?.ctMin || 0,
            ctTrend: variantObj.priceCache?.ctTrend || 0
          });
          variantObj = up.variant;
          finalVariantId = up.variant.variantId;
        }

        const commitRes = store.addOrUpdateInventory({
          variantId: finalVariantId,
          language,
          deltaQty: Number(deltaQty) || 1,
          roiSignature
        });
        await store.flushSave();

        const concept = store.data.concepts[variantObj.conceptId] || {};
        const slot = store.data.expansionSlots[variantObj.slotId] || {};
        await syncVariantToLegacyStores(
          ctx,
          {
            ...variantObj,
            name: concept.localizedNames?.it || concept.canonicalName,
            englishName: concept.canonicalName,
            expansion: slot.setName,
            imageUrl: concept.imageUrl,
            imageUrlLarge: concept.imageUrlLarge
          },
          language,
          Number(deltaQty) || 1
        );

        savedCount += Number(deltaQty) || 1;
        results.push({ variantId: finalVariantId, ...commitRes });
      }

      sendJson(res, 200, {
        success: true,
        savedCount,
        distinctCommitted: results.length,
        results
      });
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  sendJson(res, 404, { success: false, error: 'Endpoint non trovato' });
  return true;
}

module.exports = { handleScannerRequest, getLanIpAddresses, getStore, hydrateGeminiKeyFromDb };
