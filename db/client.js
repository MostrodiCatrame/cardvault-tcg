const path = require('path');
const { createClient } = require('@libsql/client');

// Carica variabili d'ambiente da .env in sviluppo locale (su Render vengono iniettate direttamente)
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

let clientInstance = null;
let initialized = false;

function getDatabaseUrl() {
  const raw = (process.env.TURSO_DATABASE_URL || '').trim();
  if (raw) return raw;
  // Fallback locale SQLite solo se TURSO_DATABASE_URL non è impostata
  const localPath = path.join(__dirname, '..', 'local.db').replace(/\\/g, '/');
  return `file:${localPath}`;
}

function getClient() {
  if (!clientInstance) {
    const url = getDatabaseUrl();
    const authToken = (process.env.TURSO_AUTH_TOKEN || '').trim() || undefined;
    clientInstance = createClient(authToken ? { url, authToken } : { url });
  }
  return clientInstance;
}

function resetClient() {
  if (clientInstance && typeof clientInstance.close === 'function') {
    try {
      clientInstance.close();
    } catch (e) {}
  }
  clientInstance = null;
  initialized = false;
}

function normalizeKeyPart(val) {
  return String(val || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function computeCardKey(card, fallbackIndex = 0) {
  const code = normalizeKeyPart(card?.code);
  if (code) {
    return [
      normalizeKeyPart(card?.game || 'yugioh'),
      code,
      normalizeKeyPart(card?.rarity),
      normalizeKeyPart(card?.edition),
      normalizeKeyPart(card?.language),
      normalizeKeyPart(card?.condition)
    ].join('|');
  }
  if (card && card.id !== undefined && card.id !== null && String(card.id).trim() !== '') {
    return `id:${String(card.id).trim()}`;
  }
  if (card && card.num !== undefined && card.num !== null && String(card.num).trim() !== '') {
    return `num:${String(card.num).trim()}`;
  }
  return `name:${normalizeKeyPart(card?.name || card?.englishName || 'unknown')}|idx:${fallbackIndex}`;
}

function computeWantKey(want, fallbackIndex = 0) {
  return computeCardKey(want, fallbackIndex);
}

async function initDb() {
  if (initialized) return;
  const client = getClient();

  const ddlStatements = [
    `CREATE TABLE IF NOT EXISTS portfolio_cards (
      card_key TEXT PRIMARY KEY,
      id INTEGER,
      num INTEGER,
      game TEXT NOT NULL DEFAULT 'yugioh',
      name TEXT,
      code TEXT,
      rarity TEXT,
      edition TEXT,
      language TEXT,
      condition TEXT,
      quantity INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      payload_json TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_portfolio_cards_game ON portfolio_cards(game)`,
    `CREATE INDEX IF NOT EXISTS idx_portfolio_cards_code ON portfolio_cards(code)`,

    `CREATE TABLE IF NOT EXISTS portfolio_wants (
      want_key TEXT PRIMARY KEY,
      id INTEGER,
      game TEXT NOT NULL DEFAULT 'yugioh',
      name TEXT,
      code TEXT,
      updated_at TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      payload_json TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_portfolio_wants_game ON portfolio_wants(game)`,

    `CREATE TABLE IF NOT EXISTS concepts (
      id TEXT PRIMARY KEY,
      game_id TEXT NOT NULL,
      canonical_name TEXT,
      passcode TEXT,
      payload_json TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_concepts_game ON concepts(game_id)`,
    `CREATE INDEX IF NOT EXISTS idx_concepts_passcode ON concepts(passcode)`,

    `CREATE TABLE IF NOT EXISTS sets (
      id TEXT PRIMARY KEY,
      game_id TEXT NOT NULL,
      set_code TEXT,
      set_name TEXT,
      hydrated_full INTEGER NOT NULL DEFAULT 0,
      payload_json TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_sets_game ON sets(game_id)`,

    `CREATE TABLE IF NOT EXISTS expansion_slots (
      id TEXT PRIMARY KEY,
      game_id TEXT NOT NULL,
      set_id TEXT NOT NULL,
      concept_id TEXT,
      collector_number TEXT,
      slot_order INTEGER NOT NULL DEFAULT 999,
      payload_json TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_slots_set ON expansion_slots(set_id)`,
    `CREATE INDEX IF NOT EXISTS idx_slots_concept ON expansion_slots(concept_id)`,

    `CREATE TABLE IF NOT EXISTS variants (
      id TEXT PRIMARY KEY,
      game_id TEXT NOT NULL,
      set_id TEXT NOT NULL,
      slot_id TEXT NOT NULL,
      concept_id TEXT,
      printed_code TEXT,
      rarity TEXT,
      edition TEXT,
      payload_json TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_variants_set ON variants(set_id)`,
    `CREATE INDEX IF NOT EXISTS idx_variants_slot ON variants(slot_id)`,
    `CREATE INDEX IF NOT EXISTS idx_variants_concept ON variants(concept_id)`,

    `CREATE TABLE IF NOT EXISTS inventory (
      id TEXT PRIMARY KEY,
      game_id TEXT NOT NULL,
      set_id TEXT NOT NULL,
      slot_id TEXT NOT NULL,
      concept_id TEXT NOT NULL,
      variant_id TEXT NOT NULL,
      language TEXT,
      quantity INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT,
      payload_json TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_inventory_game ON inventory(game_id)`,
    `CREATE INDEX IF NOT EXISTS idx_inventory_set ON inventory(set_id)`,

    `CREATE TABLE IF NOT EXISTS expansion_progress (
      id TEXT PRIMARY KEY,
      game_id TEXT NOT NULL,
      updated_at TEXT,
      payload_json TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_progress_game ON expansion_progress(game_id)`,

    `CREATE TABLE IF NOT EXISTS app_kv (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`
  ];

  await client.batch(ddlStatements, 'write');
  initialized = true;
}

async function pingDb() {
  const client = getClient();
  const res = await client.execute('SELECT 1 AS ok');
  return Boolean(res && res.rows && res.rows.length > 0);
}

async function batchExecute(statements, chunkSize = 200) {
  if (!Array.isArray(statements) || statements.length === 0) return;
  const client = getClient();
  for (let i = 0; i < statements.length; i += chunkSize) {
    const chunk = statements.slice(i, i + chunkSize);
    await client.batch(chunk, 'write');
  }
}

async function getKv(key) {
  const client = getClient();
  const res = await client.execute({
    sql: 'SELECT value_json FROM app_kv WHERE key = ?',
    args: [String(key)]
  });
  if (!res.rows || res.rows.length === 0) return null;
  try {
    return JSON.parse(res.rows[0].value_json);
  } catch (e) {
    return null;
  }
}

async function setKv(key, value) {
  const client = getClient();
  const now = new Date().toISOString();
  await client.execute({
    sql: `INSERT INTO app_kv (key, value_json, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET
            value_json = excluded.value_json,
            updated_at = excluded.updated_at`,
    args: [String(key), JSON.stringify(value), now]
  });
}

function buildPortfolioCardUpsertStmt(card, idx, keyOverride) {
  const cardKey = keyOverride || computeCardKey(card, idx);
  const idVal = card?.id !== undefined && card?.id !== null && !Number.isNaN(Number(card.id)) ? Number(card.id) : null;
  const numVal = card?.num !== undefined && card?.num !== null && !Number.isNaN(Number(card.num)) ? Number(card.num) : null;
  const qtyVal = Math.max(0, Number(card?.quantity ?? 1) || 1);

  return {
    sql: `INSERT INTO portfolio_cards (
            card_key, id, num, game, name, code, rarity, edition, language, condition, quantity, updated_at, sort_order, payload_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(card_key) DO UPDATE SET
            id = excluded.id,
            num = excluded.num,
            game = excluded.game,
            name = excluded.name,
            code = excluded.code,
            rarity = excluded.rarity,
            edition = excluded.edition,
            language = excluded.language,
            condition = excluded.condition,
            quantity = excluded.quantity,
            updated_at = excluded.updated_at,
            sort_order = excluded.sort_order,
            payload_json = excluded.payload_json`,
    args: [
      cardKey,
      idVal,
      numVal,
      String(card?.game || 'yugioh'),
      String(card?.name || ''),
      String(card?.code || ''),
      String(card?.rarity || ''),
      String(card?.edition || ''),
      String(card?.language || ''),
      String(card?.condition || ''),
      qtyVal,
      String(card?.updatedAt || new Date().toISOString()),
      idx,
      JSON.stringify(card)
    ]
  };
}

function buildPortfolioWantUpsertStmt(want, idx, keyOverride) {
  const wantKey = keyOverride || computeWantKey(want, idx);
  const idVal = want?.id !== undefined && want?.id !== null && !Number.isNaN(Number(want.id)) ? Number(want.id) : null;

  return {
    sql: `INSERT INTO portfolio_wants (
            want_key, id, game, name, code, updated_at, sort_order, payload_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(want_key) DO UPDATE SET
            id = excluded.id,
            game = excluded.game,
            name = excluded.name,
            code = excluded.code,
            updated_at = excluded.updated_at,
            sort_order = excluded.sort_order,
            payload_json = excluded.payload_json`,
    args: [
      wantKey,
      idVal,
      String(want?.game || 'yugioh'),
      String(want?.name || ''),
      String(want?.code || ''),
      String(want?.updatedAt || new Date().toISOString()),
      idx,
      JSON.stringify(want)
    ]
  };
}

function resolveUniqueKeys(items, computeFn) {
  const seen = new Map();
  return (items || []).map((item, idx) => {
    const baseKey = computeFn(item, idx);
    if (!seen.has(baseKey)) {
      seen.set(baseKey, 1);
      return { item, idx, key: baseKey };
    }
    const count = seen.get(baseKey);
    seen.set(baseKey, count + 1);
    const suffix = item?.id !== undefined && item?.id !== null ? `id:${item.id}` : `dup:${count}`;
    return { item, idx, key: `${baseKey}#${suffix}` };
  });
}

async function loadPortfolio() {
  const client = getClient();
  const [cardsRes, wantsRes, meta] = await Promise.all([
    client.execute('SELECT payload_json FROM portfolio_cards ORDER BY sort_order ASC, id ASC'),
    client.execute('SELECT payload_json FROM portfolio_wants ORDER BY sort_order ASC, id ASC'),
    getKv('portfolio_meta')
  ]);

  const cards = [];
  for (const row of cardsRes.rows || []) {
    try {
      cards.push(JSON.parse(row.payload_json));
    } catch (e) {}
  }

  const wants = [];
  for (const row of wantsRes.rows || []) {
    try {
      wants.push(JSON.parse(row.payload_json));
    } catch (e) {}
  }

  if (cards.length === 0 && wants.length === 0 && !meta) {
    return null;
  }

  return {
    cards,
    wants,
    lastUpdated: meta?.lastUpdated || new Date().toLocaleString('it-IT'),
    lastUpdatedIso: meta?.lastUpdatedIso || new Date().toISOString()
  };
}

async function savePortfolio(portfolioData, options = {}) {
  const { replace = true } = options;
  const client = getClient();
  const cards = Array.isArray(portfolioData?.cards) ? portfolioData.cards : [];
  const wants = Array.isArray(portfolioData?.wants) ? portfolioData.wants : [];
  const lastUpdated = portfolioData?.lastUpdated || new Date().toLocaleString('it-IT');
  const lastUpdatedIso = portfolioData?.lastUpdatedIso || new Date().toISOString();

  const cardEntries = resolveUniqueKeys(cards, computeCardKey);
  const wantEntries = resolveUniqueKeys(wants, computeWantKey);

  const stmts = [];
  for (const { item, idx, key } of cardEntries) {
    stmts.push(buildPortfolioCardUpsertStmt(item, idx, key));
  }
  for (const { item, idx, key } of wantEntries) {
    stmts.push(buildPortfolioWantUpsertStmt(item, idx, key));
  }

  await batchExecute(stmts, 200);

  if (replace) {
    const keepCardKeys = new Set(cardEntries.map((e) => e.key));
    const existingCards = await client.execute('SELECT card_key FROM portfolio_cards');
    const deleteStmts = [];
    for (const row of existingCards.rows || []) {
      if (!keepCardKeys.has(row.card_key)) {
        deleteStmts.push({ sql: 'DELETE FROM portfolio_cards WHERE card_key = ?', args: [row.card_key] });
      }
    }

    const keepWantKeys = new Set(wantEntries.map((e) => e.key));
    const existingWants = await client.execute('SELECT want_key FROM portfolio_wants');
    for (const row of existingWants.rows || []) {
      if (!keepWantKeys.has(row.want_key)) {
        deleteStmts.push({ sql: 'DELETE FROM portfolio_wants WHERE want_key = ?', args: [row.want_key] });
      }
    }

    if (deleteStmts.length > 0) {
      await batchExecute(deleteStmts, 200);
    }
  }

  await setKv('portfolio_meta', { lastUpdated, lastUpdatedIso });
}

function buildConceptUpsertStmt(c) {
  return {
    sql: `INSERT INTO concepts (id, game_id, canonical_name, passcode, payload_json)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            game_id = excluded.game_id,
            canonical_name = excluded.canonical_name,
            passcode = excluded.passcode,
            payload_json = excluded.payload_json`,
    args: [
      String(c.conceptId),
      String(c.gameId || 'yugioh'),
      String(c.canonicalName || ''),
      String(c.passcode || ''),
      JSON.stringify(c)
    ]
  };
}

function buildSetUpsertStmt(s) {
  return {
    sql: `INSERT INTO sets (id, game_id, set_code, set_name, hydrated_full, payload_json)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            game_id = excluded.game_id,
            set_code = excluded.set_code,
            set_name = excluded.set_name,
            hydrated_full = excluded.hydrated_full,
            payload_json = excluded.payload_json`,
    args: [
      String(s.setId),
      String(s.gameId || 'yugioh'),
      String(s.setCode || ''),
      String(s.setName || ''),
      s.hydratedFull ? 1 : 0,
      JSON.stringify(s)
    ]
  };
}

function buildSlotUpsertStmt(sl) {
  return {
    sql: `INSERT INTO expansion_slots (id, game_id, set_id, concept_id, collector_number, slot_order, payload_json)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            game_id = excluded.game_id,
            set_id = excluded.set_id,
            concept_id = excluded.concept_id,
            collector_number = excluded.collector_number,
            slot_order = excluded.slot_order,
            payload_json = excluded.payload_json`,
    args: [
      String(sl.slotId),
      String(sl.gameId || 'yugioh'),
      String(sl.setId || ''),
      String(sl.conceptId || ''),
      String(sl.collectorNumber || ''),
      Number(sl.slotOrder) || 999,
      JSON.stringify(sl)
    ]
  };
}

function buildVariantUpsertStmt(v) {
  return {
    sql: `INSERT INTO variants (id, game_id, set_id, slot_id, concept_id, printed_code, rarity, edition, payload_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            game_id = excluded.game_id,
            set_id = excluded.set_id,
            slot_id = excluded.slot_id,
            concept_id = excluded.concept_id,
            printed_code = excluded.printed_code,
            rarity = excluded.rarity,
            edition = excluded.edition,
            payload_json = excluded.payload_json`,
    args: [
      String(v.variantId),
      String(v.gameId || 'yugioh'),
      String(v.setId || ''),
      String(v.slotId || ''),
      String(v.conceptId || ''),
      String(v.printedCode || ''),
      String(v.rarity || ''),
      String(v.edition || ''),
      JSON.stringify(v)
    ]
  };
}

function buildInventoryUpsertStmt(inv) {
  return {
    sql: `INSERT INTO inventory (id, game_id, set_id, slot_id, concept_id, variant_id, language, quantity, updated_at, payload_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            game_id = excluded.game_id,
            set_id = excluded.set_id,
            slot_id = excluded.slot_id,
            concept_id = excluded.concept_id,
            variant_id = excluded.variant_id,
            language = excluded.language,
            quantity = excluded.quantity,
            updated_at = excluded.updated_at,
            payload_json = excluded.payload_json`,
    args: [
      String(inv.inventoryId),
      String(inv.gameId || 'yugioh'),
      String(inv.setId || ''),
      String(inv.slotId || ''),
      String(inv.conceptId || ''),
      String(inv.variantId || ''),
      String(inv.language || ''),
      Number(inv.quantity) || 0,
      String(inv.updatedAt || new Date().toISOString()),
      JSON.stringify(inv)
    ]
  };
}

function buildExpansionProgressUpsertStmt(id, prog) {
  return {
    sql: `INSERT INTO expansion_progress (id, game_id, updated_at, payload_json)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            game_id = excluded.game_id,
            updated_at = excluded.updated_at,
            payload_json = excluded.payload_json`,
    args: [
      String(id),
      String(prog?.gameId || 'yugioh'),
      String(prog?.updatedAt || new Date().toISOString()),
      JSON.stringify(prog)
    ]
  };
}

async function loadFourLevelStore() {
  const client = getClient();
  const [conceptsRes, setsRes, slotsRes, variantsRes, invRes, progRes, meta] = await Promise.all([
    client.execute('SELECT id, payload_json FROM concepts'),
    client.execute('SELECT id, payload_json FROM sets'),
    client.execute('SELECT id, payload_json FROM expansion_slots'),
    client.execute('SELECT id, payload_json FROM variants'),
    client.execute('SELECT id, payload_json FROM inventory'),
    client.execute('SELECT id, payload_json FROM expansion_progress'),
    getKv('four_level_meta')
  ]);

  const toMap = (rows) => {
    const obj = {};
    for (const row of rows || []) {
      try {
        obj[row.id] = JSON.parse(row.payload_json);
      } catch (e) {}
    }
    return obj;
  };

  const concepts = toMap(conceptsRes.rows);
  const sets = toMap(setsRes.rows);
  const expansionSlots = toMap(slotsRes.rows);
  const variants = toMap(variantsRes.rows);
  const inventory = toMap(invRes.rows);
  const expansionProgress = toMap(progRes.rows);

  const hasAny =
    Object.keys(concepts).length > 0 ||
    Object.keys(sets).length > 0 ||
    Object.keys(expansionSlots).length > 0 ||
    Object.keys(variants).length > 0 ||
    Object.keys(inventory).length > 0 ||
    Object.keys(expansionProgress).length > 0 ||
    Boolean(meta);

  if (!hasAny) return null;

  return {
    version: meta?.version || 2,
    legacySyncedAtMs: meta?.legacySyncedAtMs || 0,
    legacyLastUpdated: meta?.legacyLastUpdated || '',
    legacyLastUpdatedIso: meta?.legacyLastUpdatedIso || '',
    concepts,
    sets,
    expansionSlots,
    variants,
    inventory,
    expansionProgress
  };
}

async function saveFourLevelStore(data, options = {}) {
  const { replaceInventory = false } = options;
  const stmts = [];

  for (const c of Object.values(data.concepts || {})) {
    if (c && c.conceptId) stmts.push(buildConceptUpsertStmt(c));
  }
  for (const s of Object.values(data.sets || {})) {
    if (s && s.setId) stmts.push(buildSetUpsertStmt(s));
  }
  for (const sl of Object.values(data.expansionSlots || {})) {
    if (sl && sl.slotId) stmts.push(buildSlotUpsertStmt(sl));
  }
  for (const v of Object.values(data.variants || {})) {
    if (v && v.variantId) stmts.push(buildVariantUpsertStmt(v));
  }
  for (const inv of Object.values(data.inventory || {})) {
    if (inv && inv.inventoryId) stmts.push(buildInventoryUpsertStmt(inv));
  }
  for (const [id, prog] of Object.entries(data.expansionProgress || {})) {
    if (id && prog) stmts.push(buildExpansionProgressUpsertStmt(id, prog));
  }

  await batchExecute(stmts, 200);

  if (replaceInventory) {
    const client = getClient();
    const keepInvIds = new Set(Object.keys(data.inventory || {}));
    const existingInv = await client.execute('SELECT id FROM inventory');
    const delStmts = [];
    for (const row of existingInv.rows || []) {
      if (!keepInvIds.has(row.id)) {
        delStmts.push({ sql: 'DELETE FROM inventory WHERE id = ?', args: [row.id] });
      }
    }
    if (delStmts.length > 0) {
      await batchExecute(delStmts, 200);
    }
  }

  await setKv('four_level_meta', {
    version: data.version || 2,
    legacySyncedAtMs: data.legacySyncedAtMs || 0,
    legacyLastUpdated: data.legacyLastUpdated || '',
    legacyLastUpdatedIso: data.legacyLastUpdatedIso || ''
  });
}

async function saveFourLevelDelta(data, dirty) {
  const stmts = [];

  for (const id of dirty.concepts || []) {
    const c = data.concepts?.[id];
    if (c) stmts.push(buildConceptUpsertStmt(c));
  }
  for (const id of dirty.sets || []) {
    const s = data.sets?.[id];
    if (s) stmts.push(buildSetUpsertStmt(s));
  }
  for (const id of dirty.expansionSlots || []) {
    const sl = data.expansionSlots?.[id];
    if (sl) stmts.push(buildSlotUpsertStmt(sl));
  }
  for (const id of dirty.variants || []) {
    const v = data.variants?.[id];
    if (v) stmts.push(buildVariantUpsertStmt(v));
  }
  for (const id of dirty.inventory || []) {
    const inv = data.inventory?.[id];
    if (inv) stmts.push(buildInventoryUpsertStmt(inv));
  }
  for (const id of dirty.deletedInventory || []) {
    stmts.push({ sql: 'DELETE FROM inventory WHERE id = ?', args: [String(id)] });
  }
  for (const id of dirty.expansionProgress || []) {
    const prog = data.expansionProgress?.[id];
    if (prog) stmts.push(buildExpansionProgressUpsertStmt(id, prog));
  }

  if (stmts.length > 0) {
    await batchExecute(stmts, 200);
  }

  if (dirty.meta) {
    await setKv('four_level_meta', {
      version: data.version || 2,
      legacySyncedAtMs: data.legacySyncedAtMs || 0,
      legacyLastUpdated: data.legacyLastUpdated || '',
      legacyLastUpdatedIso: data.legacyLastUpdatedIso || ''
    });
  }
}

async function clearFourLevelStore() {
  await initDb();
  const client = getClient();
  const nowIso = new Date().toISOString();
  const nowIt = new Date().toLocaleString('it-IT');
  await batchExecute([
    { sql: 'DELETE FROM inventory', args: [] },
    { sql: 'DELETE FROM expansion_progress', args: [] },
    { sql: 'DELETE FROM variants', args: [] },
    { sql: 'DELETE FROM expansion_slots', args: [] },
    { sql: 'DELETE FROM sets', args: [] },
    { sql: 'DELETE FROM concepts', args: [] }
  ], 50);
  await setKv('four_level_meta', {
    version: Date.now(),
    legacySyncedAtMs: Date.now(),
    legacyLastUpdated: nowIt,
    legacyLastUpdatedIso: nowIso
  });
}

async function getTableCounts() {
  const client = getClient();
  const tables = [
    'portfolio_cards',
    'portfolio_wants',
    'concepts',
    'sets',
    'expansion_slots',
    'variants',
    'inventory',
    'expansion_progress',
    'app_kv'
  ];
  const counts = {};
  for (const t of tables) {
    const res = await client.execute(`SELECT COUNT(*) AS cnt FROM ${t}`);
    counts[t] = Number(res.rows?.[0]?.cnt || 0);
  }
  return counts;
}

module.exports = {
  getDatabaseUrl,
  getClient,
  resetClient,
  initDb,
  pingDb,
  batchExecute,
  computeCardKey,
  computeWantKey,
  resolveUniqueKeys,
  getKv,
  setKv,
  loadPortfolio,
  savePortfolio,
  loadFourLevelStore,
  saveFourLevelStore,
  saveFourLevelDelta,
  clearFourLevelStore,
  getTableCounts
};
