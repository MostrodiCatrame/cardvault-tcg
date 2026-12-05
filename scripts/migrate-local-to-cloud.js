#!/usr/bin/env node
/**
 * Script una-tantum idempotente: migra i dati locali JSON di CardVault verso Turso (libSQL).
 *
 * Uso:
 *   npm run migrate:cloud -- --dry-run   (verifica conteggi e piano senza scrivere)
 *   npm run migrate:cloud                (esegue migrazione idempotente e verifica conteggi remoti)
 *
 * Richiede TURSO_DATABASE_URL (e TURSO_AUTH_TOKEN per URL remoti libsql://) in .env o nell'ambiente.
 */

const fs = require('fs');
const path = require('path');
const dbClient = require('../db/client');

const ROOT_DIR = path.join(__dirname, '..');
const isDryRun = process.argv.includes('--dry-run');

function readJsonIfExists(filename) {
  const fullPath = path.join(ROOT_DIR, filename);
  if (!fs.existsSync(fullPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(fullPath, 'utf-8'));
  } catch (err) {
    throw new Error(`Impossibile leggere ${filename}: ${err.message}`);
  }
}

async function main() {
  const dbUrl = dbClient.getDatabaseUrl();
  const maskedUrl = dbUrl.startsWith('file:') ? dbUrl : dbUrl.replace(/:\/\/([^@]*@)?/, '://');

  console.log('==========================================================');
  console.log(' CardVault TCG — Migrazione Dati Locali -> Turso Cloud');
  console.log('==========================================================');
  console.log(`Modalità : ${isDryRun ? 'DRY-RUN (nessuna scrittura sul DB)' : 'SCRITTURA IDEMPOTENTE'}`);
  console.log(`Target DB: ${maskedUrl}`);
  console.log('');

  // 1. Lettura sorgenti locali (sola lettura)
  const portfolio = readJsonIfExists('data_portfolio.json');
  const fourLevel = readJsonIfExists('data_4level_arch.json');
  const authConfig = readJsonIfExists('.auth_config.json');
  const justTcgUsage = readJsonIfExists('.justtcg_usage.json');

  const cards = Array.isArray(portfolio?.cards) ? portfolio.cards : [];
  const wants = Array.isArray(portfolio?.wants) ? portfolio.wants : [];

  const conceptsCount = Object.keys(fourLevel?.concepts || {}).length;
  const setsCount = Object.keys(fourLevel?.sets || {}).length;
  const slotsCount = Object.keys(fourLevel?.expansionSlots || {}).length;
  const variantsCount = Object.keys(fourLevel?.variants || {}).length;
  const inventoryCount = Object.keys(fourLevel?.inventory || {}).length;
  const progressCount = Object.keys(fourLevel?.expansionProgress || {}).length;

  const kvKeysToWrite = [];
  if (portfolio) kvKeysToWrite.push('portfolio_meta');
  if (fourLevel) kvKeysToWrite.push('four_level_meta');
  if (authConfig) kvKeysToWrite.push('auth_config');
  if (justTcgUsage) kvKeysToWrite.push('justtcg_usage');

  const expected = {
    portfolio_cards: cards.length,
    portfolio_wants: wants.length,
    concepts: conceptsCount,
    sets: setsCount,
    expansion_slots: slotsCount,
    variants: variantsCount,
    inventory: inventoryCount,
    expansion_progress: progressCount,
    app_kv_keys: kvKeysToWrite.length
  };

  console.log('Sorgenti locali rilevate (sola lettura):');
  console.log(`  - data_portfolio.json   : ${portfolio ? `${cards.length} carte, ${wants.length} wants` : 'non trovato'}`);
  console.log(`  - data_4level_arch.json : ${fourLevel ? `${conceptsCount} concepts, ${setsCount} sets, ${slotsCount} slots, ${variantsCount} variants, ${inventoryCount} inventory, ${progressCount} progress` : 'non trovato'}`);
  console.log(`  - .auth_config.json     : ${authConfig ? (authConfig.enabled ? 'presente (2FA attiva)' : 'presente (2FA disattiva)') : 'non trovato'}`);
  console.log(`  - .justtcg_usage.json   : ${justTcgUsage ? `presente (${justTcgUsage.currentMonth}, count=${justTcgUsage.count})` : 'non trovato'}`);
  console.log('');

  // Verifica unicità delle chiavi deterministiche
  const cardEntries = dbClient.resolveUniqueKeys(cards, dbClient.computeCardKey);
  const wantEntries = dbClient.resolveUniqueKeys(wants, dbClient.computeWantKey);
  const distinctCardKeys = new Set(cardEntries.map((e) => e.key)).size;
  const distinctWantKeys = new Set(wantEntries.map((e) => e.key)).size;

  console.log(`Chiavi deterministiche calcolate: ${distinctCardKeys}/${cards.length} portfolio_cards, ${distinctWantKeys}/${wants.length} portfolio_wants.`);

  if (isDryRun) {
    console.log('');
    console.log('[DRY-RUN] Nessuna modifica effettuata. Rilancia senza --dry-run per eseguire la migrazione.');
    return;
  }

  // 2. Connessione, init schema e ping
  const t0 = Date.now();
  await dbClient.initDb();
  await dbClient.pingDb();
  console.log('Connessione DB verificata e schema pronto.');

  // 3. Upsert idempotente portfolio_cards + portfolio_wants + portfolio_meta (replace: false -> non cancella righe extra)
  if (portfolio) {
    process.stdout.write(`Migrazione portfolio (${cards.length} carte, ${wants.length} wants)... `);
    await dbClient.savePortfolio(
      {
        cards,
        wants,
        lastUpdated: portfolio.lastUpdated || new Date().toLocaleString('it-IT'),
        lastUpdatedIso: portfolio.lastUpdatedIso || new Date().toISOString()
      },
      { replace: false }
    );
    console.log('OK');
  }

  // 4. Upsert idempotente store 4 livelli in ordine gerarchico (batch transazionali)
  if (fourLevel) {
    const total4Level = conceptsCount + setsCount + slotsCount + variantsCount + inventoryCount + progressCount;
    process.stdout.write(`Migrazione catalogo 4 livelli (${total4Level} record totali in batch)... `);
    await dbClient.saveFourLevelStore(fourLevel, { replaceInventory: false });
    console.log('OK');
  }

  // 5. Upsert idempotente app_kv (auth_config, justtcg_usage)
  if (authConfig) {
    process.stdout.write('Migrazione .auth_config.json -> app_kv[auth_config]... ');
    await dbClient.setKv('auth_config', authConfig);
    console.log('OK');
  }

  if (justTcgUsage) {
    process.stdout.write('Migrazione .justtcg_usage.json -> app_kv[justtcg_usage]... ');
    await dbClient.setKv('justtcg_usage', justTcgUsage);
    console.log('OK');
  }

  // 6. Controllo finale automatico: SELECT COUNT(*) su ogni tabella remota
  const remoteCounts = await dbClient.getTableCounts();
  const elapsedSec = ((Date.now() - t0) / 1000).toFixed(2);

  console.log('');
  console.log(`Verifica conteggi su DB (${elapsedSec}s):`);
  const checks = [
    ['portfolio_cards', expected.portfolio_cards, remoteCounts.portfolio_cards],
    ['portfolio_wants', expected.portfolio_wants, remoteCounts.portfolio_wants],
    ['concepts', expected.concepts, remoteCounts.concepts],
    ['sets', expected.sets, remoteCounts.sets],
    ['expansion_slots', expected.expansion_slots, remoteCounts.expansion_slots],
    ['variants', expected.variants, remoteCounts.variants],
    ['inventory', expected.inventory, remoteCounts.inventory],
    ['expansion_progress', expected.expansion_progress, remoteCounts.expansion_progress],
    ['app_kv', expected.app_kv_keys, remoteCounts.app_kv]
  ];

  let allOk = true;
  for (const [table, exp, actual] of checks) {
    const ok = actual >= exp;
    if (!ok) allOk = false;
    const status = actual === exp ? 'MATCH' : ok ? 'OK (>= atteso)' : 'MISMATCH';
    console.log(`  - ${table.padEnd(20)} locale=${String(exp).padStart(5)} | remoto=${String(actual).padStart(5)} | ${status}`);
  }

  console.log('');
  if (!allOk) {
    console.error('ATTENZIONE: alcuni conteggi remoti risultano inferiori a quelli locali.');
    process.exitCode = 1;
  } else {
    console.log('Migrazione completata con successo! Rilanciare lo script è sicuro e idempotente (0 duplicati).');
  }
}

main()
  .catch((err) => {
    console.error('Errore durante la migrazione:', err);
    process.exitCode = 1;
  })
  .finally(() => {
    dbClient.resetClient();
  });
