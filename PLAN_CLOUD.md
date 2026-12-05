# Piano Migrazione Cloud — CardVault Multi-TCG (Render Free + Turso)

## 1. Stato attuale del database e dati locali
Attualmente il backend (`CardVault_GitHub/`, Node.js puro con modulo `http`, senza DBMS né ORM) salva tutti i dati su **file JSON/CSV locali** tramite `fs.readFileSync` / `fs.writeFileSync` (che su Render Free andrebbero persi a ogni riavvio/deploy per via del filesystem effimero):

- **Portfolio principale**: `CardVault_GitHub/data_portfolio.json` (`242` carte, `0` wants, `lastUpdated`, `lastUpdatedIso`).
- **Catalogo & Inventario 4 livelli**: `CardVault_GitHub/data_4level_arch.json` (`2712` concepts, `228` sets, `3318` expansionSlots, `5964` variants, `241` inventory, `expansionProgress`) gestito da `tcg_architecture/four_level_store.js`.
- **Stato e config locali**: `CardVault_GitHub/.auth_config.json` (credenziali 2FA/TOTP), `CardVault_GitHub/.justtcg_usage.json` (contatore quota mensile JustTCG), `CardVault_GitHub/tcg_architecture/meta_decks_cache_*.json` (cache meta deck).
- **Export / fallback derivati**: `CardVault_GitHub/Listino_Prezzi_Yugioh_Cardmarket_CardTrader.csv` e `CardVault_GitHub/cards-data.js`.

---

## 2. Scelta database cloud: Turso vs Neon
**Scelta: Turso (libSQL / SQLite cloud)** tramite `@libsql/client`.
Non essendoci ancora un ORM né Postgres, Turso offre un piano gratuito permanente (fino a 9 GB) senza dipendenze native/C++, supporta sia `file:local.db` in locale sia `libsql://` su Render e consente upsert SQLite immediati (`ON CONFLICT DO UPDATE`) con modifiche minime all'architettura in-memory di `server.js` e `four_level_store.js`.

---

## 3. File da modificare / creare

### A. Connessione DB da variabili d'ambiente (`TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`)
- `package.json`: aggiungere `@libsql/client` (e `dotenv` per sviluppo locale) e lo script `"migrate:cloud": "node scripts/migrate-local-to-cloud.js"`.
- `db/client.js` *(nuovo)*: inizializza il client Turso da `process.env.TURSO_DATABASE_URL` e `process.env.TURSO_AUTH_TOKEN`, esegue `initDb()` (`CREATE TABLE IF NOT EXISTS`) per `portfolio_cards`, `portfolio_wants`, `concepts`, `sets`, `expansion_slots`, `variants`, `inventory`, `expansion_progress`, `app_kv` (per `auth_config`, `justtcg_usage`, metadati) ed espone helper di lettura/scrittura.
- `server.js`:
  - Rimuovere il `CARDTRADER_TOKEN` hardcoded (riga 25) usando `process.env.CARDTRADER_TOKEN` (con fallback a `.cardtrader_token` solo in locale).
  - Sostituire la persistenza su disco in `getStoredPortfolio()` / `saveAllStores()` (righe 647–875), `loadAuthConfig()` / `saveAuthConfig()` (righe 234–250) e `loadJustTcgUsage()` / `saveJustTcgUsage()` (righe 77–122) con cache in-memory idratata da Turso all'avvio + write-through asincrono su Turso.
  - Aggiornare a `await` gli handler che scrivono stato (`/api/portfolio`, `/api/save-portfolio`, `/api/auth/*`, `/api/marketplaces/*`).
- `tcg_architecture/four_level_store.js`: sostituire `fs.readFileSync`/`fs.writeFileSync` in `ensureLoaded()` e `save()` (righe 151–195) con caricamento/salvataggio su Turso tramite `db/client.js`, eliminando il controllo `mtime` su `data_portfolio.json`.
- `scanner_routes.js`: adeguare `getStore(ctx)` e `syncVariantToLegacyStores()` (righe 38–47, 97–159) al salvataggio asincrono su DB e leggere `GEMINI_API_KEY` da `process.env.GEMINI_API_KEY` senza dipendere da `.gemini_token` su disco.
- `tcg_architecture/meta_deck_repository.js`: spostare la cache `meta_decks_cache_*.json` in memoria (o su `app_kv` in Turso), mantenendo solo il seed statico `meta_decks_yugioh.json` dal repo.

### B. Porta e host (`process.env.PORT || 3000` e `0.0.0.0`)
- `server.js` (righe 11 e 1996): **già configurato** su `const PORT = process.env.PORT || 3000` e `server.listen(PORT, '0.0.0.0', ...)`. Avvolgere l'avvio in una funzione `async function bootstrap()` così `server.listen(...)` parta solo dopo `await initDb()` e idratazione iniziale da Turso.

### C. Endpoint leggero `GET /health`
- `server.js` (dopo la gestione `OPTIONS` a riga 1276, prima del blocco auth 2FA): aggiungere `GET /health` non autenticato che esegua un ping leggero (`SELECT 1` su Turso) e risponda `200 OK` con `{ "status": "ok", "db": "ok", "uptime": ... }` (oppure `503` se il DB non è raggiungibile).
- `render.yaml`: aggiungere `healthCheckPath: /health` e dichiarare con `sync: false` le env var `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`, `JUSTTCG_API_KEY`, `GEMINI_API_KEY` (oltre a `CARDTRADER_TOKEN` già presente).

### D. `.env.example` e verifica `.gitignore`
- `.env.example` *(nuovo)*: elencare `PORT=3000`, `TURSO_DATABASE_URL=`, `TURSO_AUTH_TOKEN=`, `CARDTRADER_TOKEN=`, `JUSTTCG_API_KEY=`, `GEMINI_API_KEY=`.
- `.gitignore`: attualmente esclude solo `node_modules/`, `.DS_Store`, `*.log`, `.cardtrader_token`, `.justtcg_token`, `.gemini_token`. Aggiungere:
  - `.env`, `.env.*`, `!.env.example`
  - `*.db`, `*.sqlite`, `*.sqlite3`, `*.db-wal`, `*.db-shm`
  - `.auth_config.json`, `.justtcg_usage.json`, `data_portfolio.json`, `data_4level_arch.json`, `tcg_architecture/meta_decks_cache_*.json`
  *(Se i JSON locali risultano già tracciati in Git, rimuoverli dall'indice con `git rm --cached` prima del push.)*

---

## 4. Piano script una-tantum `migrate-local-to-cloud`
File previsto: `scripts/migrate-local-to-cloud.js` (da lanciare in locale con `npm run migrate:cloud` dopo aver impostato `TURSO_DATABASE_URL` e `TURSO_AUTH_TOKEN` in `.env`).

1. **Lettura sorgenti locali (sola lettura)**:
   - Carica `data_portfolio.json`, `data_4level_arch.json`, `.auth_config.json` (se presente) e `.justtcg_usage.json` (se presente).
   - Stampa i conteggi locali attesi prima di iniziare.
2. **Chiavi deterministiche anti-duplicazione (idempotenza)**:
   - `portfolio_cards`: chiave univoca `card_key` deterministica (`game|code|rarity|edition|language|condition` normalizzati, fallback `id:<id>`) con `INSERT ... ON CONFLICT(card_key) DO UPDATE SET ...`.
   - `portfolio_wants`: chiave univoca `want_key` analoga con `ON CONFLICT(want_key) DO UPDATE`.
   - Store 4 livelli (`concepts`, `sets`, `expansion_slots`, `variants`, `inventory`, `expansion_progress`): riutilizzo diretto degli ID deterministici già presenti (`conceptId`, `setId`, `slotId`, `variantId`, `inventoryId`) con `ON CONFLICT(id) DO UPDATE`, inserendo in ordine gerarchico.
   - `app_kv`: upsert per chiave (`auth_config`, `justtcg_usage`, `portfolio_meta`).
3. **Esecuzione sicura e verifica**:
   - Supporto flag `--dry-run` per verificare il piano senza scrivere su Turso.
   - Invio a blocchi in transazione (`client.batch(..., 'write')`) per atomicità e velocità sulle ~12.000 righe complessive del catalogo.
   - Controllo finale automatico: `SELECT COUNT(*)` su ogni tabella remota confrontato con i conteggi locali; una seconda esecuzione deve restituire 0 duplicati e conteggi invariati.
