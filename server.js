// Local & Cloud Server for CardVault TCG
// Include Sincronizzazione CSV, CardTrader API v2 e Sicurezza 2FA (Password + TOTP Google/Microsoft Authenticator)

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dbClient = require('./db/client');
const metaDeckRepository = require('./tcg_architecture/meta_deck_repository');
const { handleScannerRequest, getLanIpAddresses, hydrateGeminiKeyFromDb, getStore: getScannerStore } = require('./scanner_routes');
const { handleRiftboundRequest } = require('./riftbound_deck_routes');
const { handleMtgRequest } = require('./mtg_deck_routes');

const PORT = process.env.PORT || 3000;
const ROOT_DIR = __dirname;

const TOKEN_FILE_PATH = path.join(ROOT_DIR, '.cardtrader_token');
const JUSTTCG_TOKEN_FILE = path.join(ROOT_DIR, '.justtcg_token');

// Credenziali solo da variabili d'ambiente (con fallback a file locali solo in sviluppo locale)
let CARDTRADER_TOKEN = (process.env.CARDTRADER_TOKEN || '').trim();
let JUSTTCG_API_KEY = (process.env.JUSTTCG_API_KEY || '').trim();

if (!JUSTTCG_API_KEY && fs.existsSync(JUSTTCG_TOKEN_FILE)) {
  try {
    const savedKey = fs.readFileSync(JUSTTCG_TOKEN_FILE, 'utf-8').trim();
    if (savedKey) JUSTTCG_API_KEY = savedKey;
  } catch (e) {}
}

if (!CARDTRADER_TOKEN && fs.existsSync(TOKEN_FILE_PATH)) {
  try {
    const saved = fs.readFileSync(TOKEN_FILE_PATH, 'utf-8').trim();
    if (saved) CARDTRADER_TOKEN = saved;
  } catch (e) {}
}

// ==========================================
// JUSTTCG MONTHLY QUOTA TRACKER (1.000 Req/Mese)
// ==========================================
function getCurrentMonthKey() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

function getNextResetDateStr() {
  const now = new Date();
  const nextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  return nextMonth.toLocaleDateString('it-IT', { day: '2-digit', month: 'long', year: 'numeric' });
}

function getDaysUntilReset() {
  const now = new Date();
  const nextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  const diffTime = nextMonth - now;
  return Math.max(1, Math.ceil(diffTime / (1000 * 60 * 60 * 24)));
}

let justTcgUsageCache = {
  currentMonth: getCurrentMonthKey(),
  count: 0,
  monthlyLimit: 1000,
  warningThreshold: 500,
  lastReset: new Date().toISOString()
};

async function hydrateJustTcgUsageFromDb() {
  const monthKey = getCurrentMonthKey();
  try {
    const saved = await dbClient.getKv('justtcg_usage');
    if (saved && typeof saved === 'object') {
      if (saved.currentMonth === monthKey) {
        justTcgUsageCache = { ...justTcgUsageCache, ...saved };
      } else {
        justTcgUsageCache = {
          ...justTcgUsageCache,
          ...saved,
          currentMonth: monthKey,
          count: 0,
          lastReset: new Date().toISOString()
        };
        await saveJustTcgUsage(justTcgUsageCache);
      }
    }
  } catch (e) {
    console.error('[JustTCG Usage] Errore caricamento da Turso:', e.message);
  }
}

function loadJustTcgUsage() {
  const monthKey = getCurrentMonthKey();
  if (justTcgUsageCache.currentMonth !== monthKey) {
    justTcgUsageCache = {
      ...justTcgUsageCache,
      currentMonth: monthKey,
      count: 0,
      lastReset: new Date().toISOString()
    };
    saveJustTcgUsage(justTcgUsageCache).catch(() => {});
  }
  return { ...justTcgUsageCache };
}

async function saveJustTcgUsage(usage) {
  justTcgUsageCache = { ...justTcgUsageCache, ...usage };
  try {
    await dbClient.setKv('justtcg_usage', justTcgUsageCache);
  } catch (e) {
    console.error('[JustTCG Usage] Errore salvataggio su Turso:', e.message);
  }
}

function recordJustTcgCall() {
  const usage = loadJustTcgUsage();
  usage.count += 1;
  saveJustTcgUsage(usage).catch(() => {});
  return usage;
}

function getJustTcgApiKey(explicitKey) {
  if (explicitKey && typeof explicitKey === 'string' && explicitKey.trim()) {
    return explicitKey.trim();
  }
  if (JUSTTCG_API_KEY && JUSTTCG_API_KEY.trim()) {
    return JUSTTCG_API_KEY.trim();
  }
  if (fs.existsSync(JUSTTCG_TOKEN_FILE)) {
    try {
      const saved = fs.readFileSync(JUSTTCG_TOKEN_FILE, 'utf-8').trim();
      if (saved) {
        JUSTTCG_API_KEY = saved;
        return saved;
      }
    } catch (e) {}
  }
  return '';
}

function getJustTcgUsageStats() {
  const usage = loadJustTcgUsage();
  const key = getJustTcgApiKey();
  const remaining = Math.max(0, usage.monthlyLimit - usage.count);
  const isWarning = usage.count >= usage.warningThreshold;
  const isExceeded = usage.count >= usage.monthlyLimit;
  return {
    configured: !!key,
    currentMonth: usage.currentMonth,
    count: usage.count,
    monthlyLimit: usage.monthlyLimit,
    remaining: remaining,
    warningThreshold: usage.warningThreshold,
    isWarning: isWarning,
    isExceeded: isExceeded,
    nextResetDate: getNextResetDateStr(),
    daysUntilReset: getDaysUntilReset()
  };
}

// ==========================================
// 2FA AUTHENTICATION SYSTEM (RFC 6238 TOTP)
// ==========================================
const BASE32_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Decode(base32) {
  let cleaned = base32.toUpperCase().replace(/=+$/, '').replace(/\s+/g, '');
  let bits = '';
  for (let i = 0; i < cleaned.length; i++) {
    let val = BASE32_CHARS.indexOf(cleaned.charAt(i));
    if (val === -1) continue;
    bits += val.toString(2).padStart(5, '0');
  }
  let bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    bytes.push(parseInt(bits.substr(i, 8), 2));
  }
  return Buffer.from(bytes);
}

function generateSecret(length = 20) {
  const bytes = crypto.randomBytes(length);
  let base32 = '';
  for (let i = 0; i < bytes.length; i++) {
    base32 += BASE32_CHARS.charAt(bytes[i] % 32);
  }
  return base32;
}

function verifyTOTP(secret, userCode, window = 1) {
  if (!secret || !userCode) return false;
  const epoch = Math.floor(Date.now() / 1000);
  const currentTime = Math.floor(epoch / 30);
  const key = base32Decode(secret);
  const codeStr = (userCode || '').trim();

  for (let errorWindow = -window; errorWindow <= window; errorWindow++) {
    const time = currentTime + errorWindow;
    const buf = Buffer.alloc(8);
    buf.writeBigUInt64BE(BigInt(time));
    const hmac = crypto.createHmac('sha1', key).update(buf).digest();
    const offset = hmac[hmac.length - 1] & 0xf;
    const code = ((hmac[offset] & 0x7f) << 24 | (hmac[offset + 1] & 0xff) << 16 | (hmac[offset + 2] & 0xff) << 8 | (hmac[offset + 3] & 0xff)) % 1000000;
    const genCode = code.toString().padStart(6, '0');
    if (genCode === codeStr) return true;
  }
  return false;
}

function hashPassword(password, salt) {
  return crypto.pbkdf2Sync(password, salt, 10000, 64, 'sha512').toString('hex');
}

let authConfig = {
  enabled: false,
  passwordHash: null,
  salt: null,
  totpSecret: null,
  sessionSecret: crypto.randomBytes(32).toString('hex')
};

async function loadAuthConfig() {
  try {
    const data = await dbClient.getKv('auth_config');
    if (data && data.enabled) {
      authConfig = { ...authConfig, ...data };
    }
  } catch (e) {
    console.error('[AuthConfig] Errore caricamento da Turso:', e.message);
  }
}

async function saveAuthConfig() {
  try {
    await dbClient.setKv('auth_config', authConfig);
  } catch (e) {
    console.error('[AuthConfig] Errore salvataggio su Turso:', e.message);
  }
}

function createSessionToken(userId = 'admin', rememberDays = 30) {
  const expiresAt = Date.now() + (rememberDays * 24 * 60 * 60 * 1000);
  const payload = `${userId}:${expiresAt}`;
  const signature = crypto.createHmac('sha256', authConfig.sessionSecret).update(payload).digest('hex');
  return Buffer.from(`${payload}:${signature}`).toString('base64');
}

function verifySessionToken(token) {
  if (!authConfig.enabled) return true; // Auth disabled, open access
  if (!token) return false;

  try {
    const raw = Buffer.from(token, 'base64').toString('utf-8');
    const parts = raw.split(':');
    if (parts.length !== 3) return false;
    const [userId, expiresAtStr, signature] = parts;
    const expiresAt = parseInt(expiresAtStr);

    if (isNaN(expiresAt) || Date.now() > expiresAt) return false;

    const expectedSig = crypto.createHmac('sha256', authConfig.sessionSecret).update(`${userId}:${expiresAt}`).digest('hex');
    return signature === expectedSig;
  } catch (e) {
    return false;
  }
}

function getBearerToken(req) {
  const authHeader = req.headers['authorization'];
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.substring(7).trim();
  }
  return null;
}

// Memory caches for CardTrader API (6h TTL)
const CARDTRADER_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
let gamesCache = null; // { data: Array, expiresAt: number }
let expansionsCache = null; // { data: Array, expiresAt: number }
const blueprintsCache = new Map(); // expansionId -> { data: Array, expiresAt: number }
const resolvedExpansionCache = new Map(); // `${ctGameId}:${key}` -> { data: Object|null, expiresAt: number }

function formatNumberToCsv(val) {
  if (val === undefined || val === null || isNaN(val)) return "0,00";
  return Number(val).toFixed(2).replace('.', ',');
}

function cleanStr(str) {
  return (str || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

// CardTrader HTTPS Request Helper
function fetchCardTrader(endpointPath) {
  return new Promise((resolve, reject) => {
    if (!CARDTRADER_TOKEN) {
      return reject(new Error("Token CardTrader non configurato"));
    }

    const options = {
      hostname: 'api.cardtrader.com',
      path: endpointPath,
      headers: {
        'Authorization': 'Bearer ' + CARDTRADER_TOKEN,
        'User-Agent': 'CardVault-TCG/2.0'
      }
    };

    const req = https.get(options, res => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        if (res.statusCode === 401) {
          return reject(new Error("Token CardTrader non valido o scaduto"));
        }
        if (res.statusCode >= 400) {
          return reject(new Error(`Errore CardTrader API HTTP ${res.statusCode}: ${data}`));
        }
        try {
          resolve(JSON.parse(data));
        } catch (e) {
          resolve(data);
        }
      });
    });

    req.on('error', reject);
    req.setTimeout(15000, () => {
      req.destroy();
      reject(new Error("Timeout richiesta CardTrader API"));
    });
  });
}

// Get CardTrader games list (cached 6h) and resolve game_id dynamically by normalized name/slug
async function getCardTraderGames() {
  if (gamesCache && gamesCache.expiresAt > Date.now()) {
    return gamesCache.data;
  }
  if (!CARDTRADER_TOKEN) return [];
  const raw = await fetchCardTrader('/api/v2/games');
  const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.array) ? raw.array : []);
  if (list.length > 0) {
    gamesCache = { data: list, expiresAt: Date.now() + CARDTRADER_CACHE_TTL_MS };
  }
  return list;
}

async function getCardTraderGameId(gameId) {
  const norm = cleanStr(gameId);
  if (!norm || !CARDTRADER_TOKEN) return null;

  let games = [];
  try {
    games = await getCardTraderGames();
  } catch (err) {
    console.error(`[CT_ERROR] code=games msg=${err?.message || String(err)}`);
    return null;
  }
  if (!Array.isArray(games) || games.length === 0) return null;

  const aliases = {
    yugioh: ['yugioh'],
    ygo: ['yugioh'],
    mtg: ['magic', 'magicthegathering'],
    magic: ['magic', 'magicthegathering'],
    pokemon: ['pokemon'],
    pkm: ['pokemon'],
    pkmn: ['pokemon'],
    riftbound: ['riftbound'],
    rft: ['riftbound'],
    rfb: ['riftbound']
  };
  const targets = aliases[norm] || [norm];

  for (const g of games) {
    const gNorm = cleanStr(g?.name || g?.display_name || g?.slug || '');
    if (!gNorm) continue;
    if (targets.some(t => gNorm === t || gNorm.includes(t))) {
      return Number(g.id);
    }
  }
  return null;
}

// Get all expansions (cached 6h for all games)
async function getAllExpansions() {
  if (expansionsCache && expansionsCache.expiresAt > Date.now()) {
    return expansionsCache.data;
  }
  const allExpansions = await fetchCardTrader('/api/v2/expansions');
  if (Array.isArray(allExpansions)) {
    expansionsCache = { data: allExpansions, expiresAt: Date.now() + CARDTRADER_CACHE_TTL_MS };
    return allExpansions;
  }
  return [];
}

// Get blueprints for an expansion via /blueprints/export with full pagination fallback (cached 6h)
async function getExpansionBlueprints(expansionId) {
  const cached = blueprintsCache.get(expansionId);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  let allBlueprints = [];
  try {
    const exported = await fetchCardTrader(`/api/v2/blueprints/export?expansion_id=${expansionId}`);
    if (Array.isArray(exported) && exported.length > 0) {
      allBlueprints = exported;
    }
  } catch (err) {
    // Fallback to paginated /blueprints below
  }

  if (allBlueprints.length === 0) {
    for (let page = 1; page <= 100; page++) {
      try {
        const list = await fetchCardTrader(`/api/v2/blueprints?expansion_id=${expansionId}&page=${page}`);
        if (!list || !Array.isArray(list) || list.length === 0) break;
        allBlueprints = allBlueprints.concat(list);
        if (list.length < 50) break;
      } catch (err) {
        break;
      }
    }
  }

  if (allBlueprints.length > 0) {
    blueprintsCache.set(expansionId, {
      data: allBlueprints,
      expiresAt: Date.now() + CARDTRADER_CACHE_TTL_MS
    });
  }
  return allBlueprints;
}

function getTargetLangCode(langStr) {
  if (!langStr) return null;
  const l = langStr.toLowerCase();
  if (l.includes('ita')) return 'it';
  if (l.includes('ing') || l.includes('en')) return 'en';
  if (l.includes('ted') || l.includes('de')) return 'de';
  if (l.includes('fra') || l.includes('fr')) return 'fr';
  if (l.includes('spa') || l.includes('es')) return 'es';
  if (l.includes('gia') || l.includes('jp') || l.includes('ja')) return 'ja';
  return null;
}

function getTargetConditions(condStr) {
  if (!condStr) return ['Near Mint', 'Slightly Played'];
  const c = condStr.toLowerCase();
  if (c.includes('near') || c.includes('nm')) return ['Near Mint', 'Slightly Played'];
  if (c.includes('exc') || c.includes('ex') || c.includes('slight')) return ['Near Mint', 'Slightly Played', 'Moderately Played'];
  if (c.includes('good') || c.includes('gd') || c.includes('light') || c.includes('lp')) return ['Near Mint', 'Slightly Played', 'Moderately Played', 'Played'];
  return ['Near Mint', 'Slightly Played', 'Moderately Played', 'Played', 'Poor'];
}

function extractBlueprintCollectorNumber(bp) {
  if (!bp || typeof bp !== 'object') return '';
  const fp = bp.fixed_properties || {};
  return String(fp.collector_number || fp.number || fp.code || bp.collector_number || '').trim().toUpperCase();
}

function isExtendedArtText(str) {
  return /\bextended\s*art\b|\bextended\b|\boverframe\b|\bover\s*frame\b|\bborderless\b|\bfull\s*art\b|\balt(?:ernative|ernate)?\s*art\b|\bv\.?\s*2\b/i.test(String(str || ''));
}

function parseCollectorParts(raw) {
  let s = String(raw || '').trim().replace(/^#+/, '').replace(/\s+/g, '');
  if (!s) return null;
  // Strip optional set prefix (e.g. BLMR-, MAMS-, RA03-) and optional language prefix (e.g. IT, EN)
  s = s.replace(/^[A-Za-z0-9]{2,6}-/, '');
  s = s.replace(/^(?:IT|DE|FR|ES|SP|PT|EN|JP|JA|AE|KR)(?=[A-Za-z0-9]*\d)/i, '');
  const m = /^([A-Za-z]{0,2})0*(\d+)([A-Za-z0-9]*)$/.exec(s);
  if (!m) return null;
  return {
    prefix: m[1].toUpperCase(),
    num: parseInt(m[2], 10),
    suffix: m[3].toLowerCase()
  };
}

function collectorPartsMatchSlot(a, b) {
  return Boolean(a && b && a.prefix === b.prefix && a.num === b.num);
}

function parseCollectorNumberInfo(rawCode, expCode = '') {
  const code = String(rawCode || '').trim().replace(/^#+/, '').toUpperCase();
  if (!code) {
    return { candidates: new Set(), bareNum: '', baseNumber: '', isExtended: false, parts: null };
  }

  const parts = parseCollectorParts(code);
  const candidates = new Set([code]);
  const m = /^([A-Z0-9]{2,6})-(?:IT|DE|FR|ES|SP|PT|EN|JP|JA|AE|KR)?([A-Z]{0,2}\d{1,4})(E)?$/i.exec(code);
  let setPrefix = String(expCode || '').trim().toUpperCase();
  let numPart = '';
  let isExtended = Boolean(parts && parts.suffix === 'e');

  if (parts) {
    numPart = `${parts.prefix}${parts.num}`;
  } else if (m) {
    setPrefix = m[1].toUpperCase();
    numPart = m[2].toUpperCase();
    isExtended = isExtended || Boolean(m[3]);
  } else if (code.includes('-')) {
    const segs = code.split('-');
    setPrefix = segs[0].toUpperCase();
    const rest = segs.slice(1).join('-').replace(/^(?:IT|DE|FR|ES|SP|PT|EN|JP|JA|AE|KR)/i, '').toUpperCase();
    const rm = /^([A-Z]{0,2}\d{1,4})(E)?$/i.exec(rest);
    if (rm) {
      numPart = rm[1].toUpperCase();
      isExtended = isExtended || Boolean(rm[2]);
    } else {
      numPart = rest;
    }
  } else {
    const rest = code.replace(/^(?:IT|DE|FR|ES|SP|PT|EN|JP|JA|AE|KR)/i, '').toUpperCase();
    const sm = /^([A-Z]{0,2}\d{1,4})(E)?$/i.exec(rest);
    if (sm) {
      numPart = sm[1].toUpperCase();
      isExtended = isExtended || Boolean(sm[2]);
    } else {
      numPart = rest;
    }
  }

  if (m && !setPrefix) {
    setPrefix = m[1].toUpperCase();
  } else if (!setPrefix && code.includes('-')) {
    setPrefix = code.split('-')[0].toUpperCase();
  }

  const baseNumber = parts ? `${parts.prefix}${parts.num}` : numPart.replace(/^0+(?=\d)/, '');
  if (setPrefix && numPart) {
    candidates.add(`${setPrefix}-EN${numPart}`);
    candidates.add(`${setPrefix}-${numPart}`);
  }
  if (numPart) {
    candidates.add(numPart);
  }
  if (baseNumber) {
    candidates.add(baseNumber);
    if (setPrefix) {
      candidates.add(`${setPrefix}-${baseNumber}`);
      candidates.add(`${setPrefix}-EN${baseNumber}`);
    }
  }
  return { candidates, bareNum: numPart, baseNumber, isExtended, parts };
}

function blueprintMatchesCode(bp, codeInfo) {
  if (!codeInfo || (codeInfo.candidates.size === 0 && !codeInfo.parts)) return false;
  const bpNum = extractBlueprintCollectorNumber(bp);
  if (!bpNum) return false;
  const bpParts = parseCollectorParts(bpNum);
  if (codeInfo.parts && bpParts) {
    return collectorPartsMatchSlot(codeInfo.parts, bpParts);
  }
  const bpInfo = parseCollectorNumberInfo(bpNum);
  if (codeInfo.candidates.has(bpNum.replace(/^#+/, ''))) return true;
  return Boolean(
    (codeInfo.bareNum && bpInfo.bareNum && bpInfo.bareNum === codeInfo.bareNum) ||
    (codeInfo.baseNumber && bpInfo.baseNumber && bpInfo.baseNumber === codeInfo.baseNumber)
  );
}

function canonicalizeYgoRarity(str) {
  const raw = String(str || '').trim().toLowerCase();
  if (!raw) return '';

  const modifiers = [];
  if (/\bstarlight\b/.test(raw)) modifiers.push('starlight');
  if (/\bquarter\s*century\b|\bqcsr\b|\b25th\b/.test(raw)) modifiers.push('quarter_century');
  if (/\bprismatic\b/.test(raw)) modifiers.push('prismatic');
  if (/\bplatinum\b/.test(raw)) modifiers.push('platinum');
  if (/\bcollector'?s?\b|\bcr\b/.test(raw)) modifiers.push('collector');
  if (/\bghost\b/.test(raw)) modifiers.push('ghost');
  if (/\bgold\b/.test(raw)) modifiers.push('gold');

  let base = '';
  if (/\bultimate\b|\butr\b/.test(raw)) {
    base = 'ultimate';
  } else if (/\bsecret\b|\bsegreta\b|\bscr\b|\bqcsr\b/.test(raw)) {
    base = 'secret';
  } else if (/\bultra\b|\bur\b/.test(raw)) {
    base = 'ultra';
  } else if (/\bsuper\b(?!\s*short)|\bsr\b/.test(raw)) {
    base = 'super';
  } else if (/\bcommon\b|\bcomune\b|\bshort\s*print\b/.test(raw)) {
    base = 'common';
  } else if (/\brare\b|\brara\b|^r$/.test(raw)) {
    base = 'rare';
  }

  if (modifiers.length > 0 && !base) {
    base = 'rare';
  }

  if (!base && modifiers.length === 0) {
    if (isExtendedArtText(raw)) return '';
    return cleanStr(raw);
  }

  modifiers.sort();
  return [...modifiers, base].filter(Boolean).join(':');
}

function getBlueprintRarityCanon(bp) {
  if (!bp || typeof bp !== 'object') return '';
  const fp = bp.fixed_properties || {};
  const structuredRaw = fp.yugioh_rarity || fp.rarity || '';
  const structuredCanon = canonicalizeYgoRarity(structuredRaw);
  const versionCanon = canonicalizeYgoRarity(bp.version || '');

  // Check explicit rarity suffix/tag in blueprint name (avoid matching card names like "Ultimate Insect")
  const nameRaw = String(bp.name || '');
  const parenMatch = /\(([^)]+)\)|\[([^\]]+)\]/.exec(nameRaw);
  const titleRarityHint = parenMatch ? (parenMatch[1] || parenMatch[2] || '') : '';
  const explicitNameRarity = /\b((?:ultimate|secret|ultra|super|common|ghost|starlight|collector'?s?|quarter\s*century)\s+rare)\b/i.exec(nameRaw);
  const nameCanon = canonicalizeYgoRarity(titleRarityHint || (explicitNameRarity ? explicitNameRarity[1] : ''));

  return structuredCanon || versionCanon || nameCanon || '';
}

function isBlueprintExtended(bp) {
  if (!bp || typeof bp !== 'object') return false;
  const fp = bp.fixed_properties || {};
  const bpNum = extractBlueprintCollectorNumber(bp);
  const bpNumInfo = parseCollectorNumberInfo(bpNum);
  return Boolean(
    bpNumInfo.isExtended ||
    isExtendedArtText(bp.name) ||
    isExtendedArtText(bp.version) ||
    isExtendedArtText(fp.yugioh_rarity) ||
    isExtendedArtText(fp.rarity)
  );
}

function hasDisallowedFrameOrArtModifier(bp, card, { allowExtendedArt = false } = {}) {
  const bpText = `${bp?.name || ''} ${bp?.version || ''} ${bp?.fixed_properties?.yugioh_rarity || ''} ${bp?.fixed_properties?.rarity || ''}`.toLowerCase();
  const reqText = `${card?.rarity || ''} ${card?.artVariant || ''} ${card?.englishName || ''} ${card?.name || ''}`.toLowerCase();
  const specialTags = ['alt art', 'alternative art', 'alternate art', 'full art', 'starlight', 'quarter century', 'qcsr'];
  for (const tag of specialTags) {
    if (bpText.includes(tag) && !reqText.includes(tag)) {
      if (allowExtendedArt && (tag === 'alt art' || tag === 'alternative art' || tag === 'alternate art' || tag === 'full art')) {
        continue;
      }
      return true;
    }
  }
  if (!allowExtendedArt) {
    const reqIsExtended = isExtendedArtText(reqText) || parseCollectorNumberInfo(card?.code || '').isExtended;
    if (isBlueprintExtended(bp) && !reqIsExtended) {
      return true;
    }
  }
  return false;
}

function computeRobustCardTraderStats(prices) {
  if (!Array.isArray(prices) || prices.length === 0) {
    return { minPrice: 0, trendPrice: 0, confidence: 'none', cleanPrices: [] };
  }
  if (prices.length === 1) {
    return {
      minPrice: prices[0],
      trendPrice: prices[0],
      confidence: 'low',
      cleanPrices: prices.slice()
    };
  }
  if (prices.length === 2) {
    const minPrice = prices[0];
    const trendPrice = prices[1] > prices[0] * 3 ? prices[0] : (prices[0] + prices[1]) / 2;
    return {
      minPrice,
      trendPrice,
      confidence: 'low',
      cleanPrices: prices[1] > prices[0] * 3 ? [prices[0]] : prices.slice()
    };
  }

  const mid = Math.floor(prices.length / 2);
  const initialMedian = prices.length % 2 === 0 ? (prices[mid - 1] + prices[mid]) / 2 : prices[mid];
  let filtered = prices.filter(p => p <= initialMedian * 3);
  const withoutLow = filtered.filter(p => p >= initialMedian / 3);
  if (withoutLow.length >= 2) {
    filtered = withoutLow;
  }
  if (filtered.length === 0) {
    filtered = [prices[0]];
  }

  const minPrice = filtered[0];
  const cluster = filtered.slice(0, Math.min(5, filtered.length));
  const cMid = Math.floor(cluster.length / 2);
  const trendPrice = cluster.length % 2 === 0 ? (cluster[cMid - 1] + cluster[cMid]) / 2 : cluster[cMid];
  const confidence = filtered.length >= 3 ? 'high' : (filtered.length >= 2 ? 'medium' : 'low');

  return {
    minPrice,
    trendPrice,
    confidence,
    cleanPrices: filtered
  };
}

function extractFilteredCardTraderPrices(items, card) {
  const getPrice = p => (p.price_cents ? p.price_cents / 100 : (p.price && p.price.cents ? p.price.cents / 100 : 0));
  const targetLang = String(getTargetLangCode(card.language) || '').trim().toLowerCase();
  const is1st = (card.edition || '').toLowerCase().includes('1');
  const rawCardRarity = String(card.rarity || '').trim();
  const hasInvalidRarity = !rawCardRarity || /^\d+$/.test(rawCardRarity);
  const targetRarityCanon = (card.blueprintVerified && hasInvalidRarity) ? '' : canonicalizeYgoRarity(rawCardRarity);
  const nmToMpConds = ['Near Mint', 'Slightly Played', 'Moderately Played'];
  const plToPoConds = ['Played', 'Poor'];
  const euLangs = ['en', 'it', 'de', 'fr', 'es', 'pt'];
  const isTargetEu = !targetLang || euLangs.includes(targetLang);

  const getItemLang = (ph) => {
    return String(ph.yugioh_language || ph.mtg_language || ph.pokemon_language || ph.language || '').trim().toLowerCase();
  };

  const isCleanListing = (p) => {
    if (getPrice(p) <= 0) return false;
    const ph = p.properties_hash || {};
    if (ph.graded === true || ph.signed === true || ph.altered === true) return false;
    const itemLang = getItemLang(ph);
    if (isTargetEu && itemLang && !euLangs.includes(itemLang)) return false;
    return true;
  };

  const checkRarity = (p) => {
    if (!targetRarityCanon) return true;
    const ph = p.properties_hash || {};
    const prodRarityRaw = ph.yugioh_rarity || ph.mtg_rarity || ph.pokemon_rarity || ph.rarity || '';
    const prodRarityCanon = canonicalizeYgoRarity(prodRarityRaw);
    if (!prodRarityCanon) return Boolean(card.blueprintVerified);
    return prodRarityCanon === targetRarityCanon;
  };

  const cleanItems = items.filter(isCleanListing);
  const rarityItems = cleanItems.filter(checkRarity);
  if (rarityItems.length === 0) {
    return {
      prices: [],
      matchedCount: 0,
      totalCount: items.length,
      afterCleanCount: cleanItems.length,
      filterLevel: 'Nessuna offerta per rarità',
      editionMatched: false,
      editionMismatch: false,
      conditionTier: 'none'
    };
  }

  let matched = [];
  let filterLevel = '';
  let editionMatched = true;
  let editionMismatch = false;
  let conditionTier = 'NM-MP';

  // a) Rarity + target language + requested edition (NM -> MP)
  if (targetLang) {
    matched = rarityItems.filter(p => {
      const ph = p.properties_hash || {};
      const edOk = !is1st || ph.first_edition === true;
      return getItemLang(ph) === targetLang && edOk && nmToMpConds.includes(ph.condition);
    });
    if (matched.length > 0) {
      filterLevel = `${targetLang.toUpperCase()} - ${card.rarity || 'Rarity'} - ${is1st ? '1st Ed' : 'Any Ed'} (NM-MP)`;
    }
  }

  // b) Fallback: Rarity + 1st Edition in European languages (NM-MP separate from PL-PO)
  if (matched.length === 0 && is1st) {
    matched = rarityItems.filter(p => {
      const ph = p.properties_hash || {};
      return euLangs.includes(getItemLang(ph)) && ph.first_edition === true && nmToMpConds.includes(ph.condition);
    });
    if (matched.length > 0) {
      filterLevel = `EU - ${card.rarity || 'Rarity'} - 1st Ed (NM-MP)`;
    } else {
      matched = rarityItems.filter(p => {
        const ph = p.properties_hash || {};
        return euLangs.includes(getItemLang(ph)) && ph.first_edition === true && plToPoConds.includes(ph.condition);
      });
      if (matched.length > 0) {
        conditionTier = 'PL-PO';
        filterLevel = `EU - ${card.rarity || 'Rarity'} - 1st Ed (PL-PO)`;
      }
    }
  }

  // c) Fallback: Rarity + any edition (NM-MP separate from PL-PO), explicitly flagging Unlimited mismatch if 1st Ed requested
  if (matched.length === 0) {
    matched = rarityItems.filter(p => {
      const ph = p.properties_hash || {};
      return nmToMpConds.includes(ph.condition);
    });
    if (matched.length > 0) {
      if (is1st) {
        editionMatched = false;
        editionMismatch = true;
      }
      filterLevel = `${card.rarity || 'Rarity'} - ${is1st ? 'Unlimited/Any Ed (Mismatch 1st)' : 'Any Ed'} (NM-MP)`;
    }
  }
  if (matched.length === 0) {
    matched = rarityItems.filter(p => {
      const ph = p.properties_hash || {};
      return plToPoConds.includes(ph.condition);
    });
    if (matched.length > 0) {
      conditionTier = 'PL-PO';
      if (is1st) {
        editionMatched = false;
        editionMismatch = true;
      }
      filterLevel = `${card.rarity || 'Rarity'} - ${is1st ? 'Unlimited/Any Ed (Mismatch 1st)' : 'Any Ed'} (PL-PO)`;
    }
  }

  const prices = matched.map(getPrice).filter(p => p > 0).sort((a, b) => a - b);
  return {
    prices,
    matchedCount: matched.length,
    totalCount: items.length,
    afterCleanCount: cleanItems.length,
    filterLevel,
    editionMatched,
    editionMismatch,
    conditionTier
  };
}

function formatCanonicalRarityLabel(canon, rawFallback = '') {
  const raw = String(rawFallback || '').trim();
  if (raw) return raw;
  const c = String(canon || '').trim();
  if (!c) return 'Standard';
  const map = {
    common: 'Common',
    rare: 'Rare',
    super: 'Super Rare',
    ultra: 'Ultra Rare',
    secret: 'Secret Rare',
    ultimate: 'Ultimate Rare',
    ghost: 'Ghost Rare',
    'starlight:rare': 'Starlight Rare',
    'starlight:secret': 'Starlight Secret Rare',
    'quarter_century:secret': 'Quarter Century Secret Rare',
    'collector:rare': "Collector's Rare",
    'prismatic:secret': 'Prismatic Secret Rare',
    'platinum:secret': 'Platinum Secret Rare',
    'gold:rare': 'Gold Rare'
  };
  return map[c] || c.replace(/[:_]/g, ' ').replace(/\b\w/g, ch => ch.toUpperCase());
}

function resolveCardTraderExpansion({ expansions, targetCtGameId, targetExpCode, cleanExpName }) {
  if (!Array.isArray(expansions) || expansions.length === 0) return null;
  const nsKey = `${targetCtGameId ?? 'any'}:${targetExpCode || cleanExpName || ''}`;
  const cached = resolvedExpansionCache.get(nsKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  const pool = (targetCtGameId !== null && targetCtGameId !== undefined)
    ? expansions.filter(e => Number(e.game_id) === Number(targetCtGameId))
    : expansions;

  let exp = null;
  if (targetExpCode) {
    const codeMatches = pool.filter(e => String(e.code || '').toLowerCase() === targetExpCode);
    if (codeMatches.length === 1) {
      exp = codeMatches[0];
    } else if (codeMatches.length > 1) {
      if (cleanExpName) {
        exp = codeMatches.find(e => cleanStr(e.name) === cleanExpName) ||
          codeMatches.find(e => cleanStr(e.name).includes(cleanExpName) || cleanExpName.includes(cleanStr(e.name))) ||
          codeMatches[0];
      } else {
        exp = codeMatches[0];
      }
    }
  }

  if (!exp && cleanExpName) {
    exp = pool.find(e => cleanStr(e.name) === cleanExpName) ||
      pool.find(e => cleanStr(e.name).includes(cleanExpName) || cleanExpName.includes(cleanStr(e.name))) ||
      null;
  }

  if (exp) {
    resolvedExpansionCache.set(nsKey, { data: exp, expiresAt: Date.now() + CARDTRADER_CACHE_TTL_MS });
  }
  return exp;
}

async function listCardTraderPrintVariants({ gameId, setCode = '', code = '', expansion = '', baseNumber = '', collectorNumber = '' } = {}) {
  if (!CARDTRADER_TOKEN) return [];
  try {
    const targetCtGameId = await getCardTraderGameId(gameId);
    const allExpansions = await getAllExpansions();
    const codePrefix = String(code || '').split('-')[0].toLowerCase().trim();
    const setCodeLower = String(setCode || '').toLowerCase().trim();
    const targetExpCode = setCodeLower || codePrefix;
    const cleanExpName = cleanStr(expansion);

    const exp = resolveCardTraderExpansion({
      expansions: allExpansions,
      targetCtGameId,
      targetExpCode,
      cleanExpName
    });
    if (!exp) return [];

    const expBlueprints = await getExpansionBlueprints(exp.id);
    if (!Array.isArray(expBlueprints) || expBlueprints.length === 0) return [];

    const rawTargetCode = code || (setCode && (baseNumber || collectorNumber) ? `${setCode}-${baseNumber || collectorNumber}` : (baseNumber || collectorNumber));
    const codeInfo = parseCollectorNumberInfo(rawTargetCode, exp.code || '');
    const targetParts = codeInfo.parts || parseCollectorParts(baseNumber || collectorNumber);

    const matchedBps = expBlueprints.filter(bp => {
      if (!targetParts && !baseNumber && codeInfo.candidates.size === 0) return true;
      const bpNum = extractBlueprintCollectorNumber(bp);
      if (!bpNum) return false;
      const bpParts = parseCollectorParts(bpNum);
      if (targetParts && bpParts) {
        return collectorPartsMatchSlot(targetParts, bpParts);
      }
      return blueprintMatchesCode(bp, codeInfo);
    });

    const enriched = matchedBps.map(bp => {
      const bpColNum = extractBlueprintCollectorNumber(bp);
      const fp = bp.fixed_properties || {};
      const canonicalRarity = getBlueprintRarityCanon(bp);
      const rawRarity = String(fp.yugioh_rarity || fp.rarity || bp.version || '').trim();
      const rarity = formatCanonicalRarityLabel(canonicalRarity, rawRarity);
      const isExtended = isBlueprintExtended(bp);
      const artVariant = isExtended ? 'extended' : 'standard';
      return {
        blueprintId: bp.id,
        collectorNumber: bpColNum,
        rarity,
        canonicalRarity,
        artVariant,
        isExtended
      };
    });

    const artSetByRarity = new Map();
    for (const item of enriched) {
      const k = item.canonicalRarity || '__none__';
      if (!artSetByRarity.has(k)) artSetByRarity.set(k, new Set());
      artSetByRarity.get(k).add(item.artVariant);
    }

    const withLabels = enriched.map(item => {
      const k = item.canonicalRarity || '__none__';
      const hasBothArts = (artSetByRarity.get(k)?.size || 0) >= 2;
      const artTag = item.isExtended
        ? (hasBothArts ? 'Extended Art (V.2)' : 'Extended Art')
        : (hasBothArts ? 'Standard (V.1)' : 'Standard');
      return {
        ...item,
        label: `${item.rarity} • ${artTag}`
      };
    });

    withLabels.sort((a, b) => {
      const rCmp = String(a.canonicalRarity || '').localeCompare(String(b.canonicalRarity || ''));
      if (rCmp !== 0) return rCmp;
      if (a.isExtended !== b.isExtended) return a.isExtended ? 1 : -1;
      return String(a.collectorNumber || '').localeCompare(String(b.collectorNumber || ''));
    });

    return withLabels;
  } catch (err) {
    console.error(`[CT_ERROR] code=${code || setCode} msg=${err?.message || String(err)}`);
    return [];
  }
}

// Find live CardTrader price for a single card (Filtered by Rarity, Language, Condition & Edition)
async function fetchCardTraderPrice(card) {
  const searchName = String(card.englishName || card.name || '').trim();
  const findSimilarBlueprints = (bpList, rawName, limit = 2) => {
    if (!Array.isArray(bpList) || bpList.length === 0 || !rawName) return [];
    const toTokens = (s) => new Set(
      String(s || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim()
        .split(/\s+/)
        .filter(t => t.length >= 2)
    );
    const targetTokens = toTokens(rawName);
    if (targetTokens.size === 0) return [];
    return bpList
      .map((b) => {
        const bTokens = toTokens(b?.name || '');
        let overlap = 0;
        for (const t of targetTokens) {
          if (bTokens.has(t)) overlap++;
        }
        const unionSize = new Set([...targetTokens, ...bTokens]).size || 1;
        return { b, overlap, score: overlap / unionSize };
      })
      .filter((x) => x.overlap > 0)
      .sort((a, b) => (b.overlap - a.overlap) || (b.score - a.score))
      .slice(0, limit)
      .map(({ b, overlap }) => ({
        id: b.id,
        name: b.name || '',
        version: b.version || '',
        rarity: `${b.fixed_properties?.yugioh_rarity || b.fixed_properties?.rarity || ''} | ver:${b.version || ''}`.trim(),
        collector_number: extractBlueprintCollectorNumber(b),
        overlap
      }));
  };

  const buildBpDebug = ({
    bpReason,
    exp = null,
    expBpCount = 0,
    numMatches = 0,
    nameMatchesCount = 0,
    numMatchesCount = 0,
    rawCount = 0,
    afterCleanCount = 0,
    candidatesSample = [],
    multiBp = false,
    artVariantResolved = null,
    rarityFallback = null,
    similarBlueprints = null,
    error = null
  }) => ({
    bpReason,
    expMatched: exp ? `${exp.code}:${exp.name}(id=${exp.id},game=${exp.game_id})` : null,
    expBpCount,
    numMatches,
    nameMatchesCount,
    numMatchesCount,
    rawCount,
    afterCleanCount,
    ...(numMatches === 0 && searchName ? { searchName } : {}),
    ...(numMatches === 0 && Array.isArray(similarBlueprints) && similarBlueprints.length > 0 ? { similarBlueprints } : {}),
    ...(rarityFallback ? { rarityFallback } : {}),
    ...(multiBp ? { multiBp: true } : {}),
    ...(artVariantResolved ? { artVariantResolved } : {}),
    candidatesSample: (candidatesSample || []).slice(0, 5),
    ...(error ? { error } : {})
  });

  if (!CARDTRADER_TOKEN) {
    return {
      success: false,
      reason: 'Token CardTrader non configurato',
      blueprintId: null,
      bpDebug: buildBpDebug({ bpReason: 'token_missing' })
    };
  }

  const targetCtGameId = await getCardTraderGameId(card.gameId || card.game);

  let allExpansions;
  try {
    allExpansions = await getAllExpansions();
  } catch (err) {
    return {
      success: false,
      reason: err.message,
      blueprintId: null,
      bpDebug: buildBpDebug({ bpReason: 'api_error', error: err.message })
    };
  }

  const expansions = allExpansions;
  const codePrefix = (card.code || '').split('-')[0].toLowerCase().trim();
  const setCodeLower = (card.setCode || '').toLowerCase().trim();
  const targetExpCode = codePrefix || setCodeLower;
  const cardCleanName = cleanStr(card.englishName || card.name);
  const cleanExpName = cleanStr(card.expansion);

  const exp = resolveCardTraderExpansion({
    expansions,
    targetCtGameId,
    targetExpCode,
    cleanExpName
  });

  if (!exp) {
    return {
      success: false,
      reason: `Espansione non trovata per codice ${card.code || card.setCode || ''}`,
      blueprintId: null,
      bpDebug: buildBpDebug({ bpReason: 'no_expansion' })
    };
  }

  let expBlueprints = [];
  try {
    expBlueprints = await getExpansionBlueprints(exp.id);
  } catch (err) {
    return {
      success: false,
      reason: err.message,
      blueprintId: null,
      bpDebug: buildBpDebug({ bpReason: 'api_error', exp, error: err.message })
    };
  }

  const codeInfo = parseCollectorNumberInfo(card.code, exp?.code || '');
  const rawCardRarity = String(card.rarity || '').trim();
  const hasInvalidNumericOrEmptyRarity = !rawCardRarity || /^\d+$/.test(rawCardRarity);
  const targetRarityCanon = hasInvalidNumericOrEmptyRarity ? '' : canonicalizeYgoRarity(rawCardRarity);
  const explicitArtRaw = String(card.artVariant || '').trim().toLowerCase();
  const reqArtExplicitExtended = explicitArtRaw === 'extended' || isExtendedArtText(card.artVariant || '') || codeInfo.isExtended;
  const reqArtExplicitStandard = /^standard|normal|base$/i.test(explicitArtRaw);
  const requestedBpId = card.blueprintId || card.cardtraderBlueprintId || null;

  const isCachedBlueprintValid = (bpId) => {
    if (!bpId) return false;
    if (!expBlueprints || expBlueprints.length === 0) return false;
    if (targetCtGameId !== null && targetCtGameId !== undefined && Number(exp.game_id) !== Number(targetCtGameId)) {
      return false;
    }
    const bp = expBlueprints.find(b => Number(b.id) === Number(bpId));
    if (!bp) return false;
    if (hasDisallowedFrameOrArtModifier(bp, card, { allowExtendedArt: true })) return false;
    if (reqArtExplicitExtended && !isBlueprintExtended(bp)) return false;
    if (reqArtExplicitStandard && isBlueprintExtended(bp)) return false;
    if (codeInfo.candidates.size > 0 && !blueprintMatchesCode(bp, codeInfo)) return false;
    if (cardCleanName && cleanStr(bp.name) && cleanStr(bp.name) !== cardCleanName && !cleanStr(bp.name).includes(cardCleanName) && !cardCleanName.includes(cleanStr(bp.name))) {
      return false;
    }
    if (targetRarityCanon) {
      const bpRarityCanon = getBlueprintRarityCanon(bp);
      if (bpRarityCanon && bpRarityCanon !== targetRarityCanon) return false;
    }
    return true;
  };

  // Ultra-fast exact lookup if cached blueprintId passes validation within the game-scoped expansion
  if (requestedBpId && isCachedBlueprintValid(requestedBpId)) {
    const cachedBp = expBlueprints.find(b => Number(b.id) === Number(requestedBpId));
    try {
      const mkt = await fetchCardTrader('/api/v2/marketplace/products?blueprint_id=' + requestedBpId);
      if (mkt) {
        const prods = Array.isArray(mkt) ? mkt : (mkt[requestedBpId] || Object.values(mkt).flat());
        if (prods && prods.length > 0) {
          const { prices, matchedCount, totalCount, afterCleanCount, filterLevel, editionMatched, editionMismatch, conditionTier } = extractFilteredCardTraderPrices(prods, { ...card, blueprintVerified: true });
          if (prices.length > 0) {
            const stats = computeRobustCardTraderStats(prices);
            return {
              success: true,
              blueprintId: requestedBpId,
              blueprintNum: cachedBp ? extractBlueprintCollectorNumber(cachedBp) : '',
              blueprintTitle: cachedBp ? `${cachedBp.name || ''}${cachedBp.version ? ` (${cachedBp.version})` : ''}`.trim() : (card.englishName || ''),
              artVariantResolved: cachedBp ? (isBlueprintExtended(cachedBp) ? 'extended' : 'standard') : undefined,
              minPrice: parseFloat(stats.minPrice.toFixed(2)),
              trendPrice: parseFloat(stats.trendPrice.toFixed(2)),
              confidence: stats.confidence,
              editionMatched,
              editionMismatch,
              conditionTier,
              listingsCount: totalCount,
              matchedListingsCount: matchedCount,
              filterLevel,
              blueprint: { id: requestedBpId, name: card.englishName },
              bpDebug: buildBpDebug({
                bpReason: matchedCount === 0 ? 'filtered_out_listings' : 'cached_bp_ok',
                exp,
                expBpCount: expBlueprints.length,
                numMatches: 1,
                rawCount: totalCount,
                afterCleanCount
              })
            };
          }
        }
      }
    } catch (err) {
      console.error(`[CT_ERROR] code=${card.code || ''} msg=${err?.message || String(err)}`);
    }
  }

  const blueprints = expBlueprints;
  if (!blueprints || blueprints.length === 0) {
    return {
      success: false,
      reason: `Nessuna carta trovata nell'espansione ${exp.name}`,
      blueprintId: null,
      bpDebug: buildBpDebug({ bpReason: 'no_number_match', exp, expBpCount: 0, numMatches: 0 })
    };
  }

  const stripParens = (s) => String(s || '').replace(/\s*(?:\([^)]*\)|\[[^\]]*\])\s*/g, ' ').trim();
  const cardBaseCleanName = cleanStr(stripParens(card.englishName || card.name));

  // Compute BOTH nameMatches and numMatches without short-circuiting
  const nameMatchedBps = cardCleanName
    ? blueprints.filter(b => {
        const bpFullClean = cleanStr(b.name);
        const bpBaseClean = cleanStr(stripParens(b.name));
        return bpFullClean === cardCleanName || (cardBaseCleanName && bpBaseClean === cardBaseCleanName);
      })
    : [];

  const numMatchedBps = (codeInfo.candidates.size > 0 || codeInfo.parts)
    ? blueprints.filter(b => blueprintMatchesCode(b, codeInfo))
    : [];

  const hasNameAffinity = (bp) => {
    if (!cardBaseCleanName) return false;
    const bpBaseClean = cleanStr(stripParens(bp?.name));
    if (!bpBaseClean) return false;
    if (bpBaseClean === cardBaseCleanName) return true;
    if (cardBaseCleanName.length >= 4 && (bpBaseClean.includes(cardBaseCleanName) || cardBaseCleanName.includes(bpBaseClean))) {
      return true;
    }
    const toTokens = (s) => new Set(
      String(s || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim()
        .split(/\s+/)
        .filter(t => t.length >= 2)
    );
    const targetTokens = toTokens(stripParens(card.englishName || card.name));
    const bpTokens = toTokens(stripParens(bp?.name));
    if (targetTokens.size === 0 || bpTokens.size === 0) return false;
    let overlap = 0;
    for (const t of targetTokens) {
      if (bpTokens.has(t)) overlap++;
    }
    return overlap / Math.min(targetTokens.size, bpTokens.size) >= 0.6;
  };

  let candidatePool = [];
  if (nameMatchedBps.length > 0) {
    const seenIds = new Set(nameMatchedBps.map(b => b.id));
    candidatePool = [...nameMatchedBps];
    for (const b of numMatchedBps) {
      if (!seenIds.has(b.id) && hasNameAffinity(b)) {
        seenIds.add(b.id);
        candidatePool.push(b);
      }
    }
  } else {
    candidatePool = [...numMatchedBps];
  }

  // Scope strictly to the matched expansion (no cross-expansion fallback)
  const sampleCandidate = (b, reason) => ({
    id: b.id,
    collector_number: extractBlueprintCollectorNumber(b),
    name: b.name || '',
    rarity: `${b.fixed_properties?.yugioh_rarity || b.fixed_properties?.rarity || ''} | ver:${b.version || ''}`.trim(),
    artVariant: isBlueprintExtended(b) ? 'extended' : 'standard',
    reason
  });

  const allRejections = [];
  const pushRejection = (b, reason) => {
    const colNum = extractBlueprintCollectorNumber(b);
    const parts = parseCollectorParts(colNum);
    allRejections.push({
      sample: sampleCandidate(b, reason),
      suffixKey: parts ? `${parts.prefix}:${parts.suffix}` : colNum
    });
  };
  const pickDiverseRejections = (limit = 5) => {
    if (allRejections.length <= limit) return allRejections.map(r => r.sample);
    const picked = [];
    const pickedIdx = new Set();
    const seenSuffix = new Set();
    for (let i = 0; i < allRejections.length && picked.length < limit; i++) {
      if (!seenSuffix.has(allRejections[i].suffixKey)) {
        seenSuffix.add(allRejections[i].suffixKey);
        picked.push(allRejections[i].sample);
        pickedIdx.add(i);
      }
    }
    for (let i = 0; i < allRejections.length && picked.length < limit; i++) {
      if (!pickedIdx.has(i)) {
        picked.push(allRejections[i].sample);
      }
    }
    return picked;
  };

  const filterByRarity = (list) => {
    const out = [];
    for (const b of list) {
      if (hasDisallowedFrameOrArtModifier(b, card, { allowExtendedArt: true })) {
        pushRejection(b, 'art_or_frame_modifier_mismatch');
        continue;
      }
      if (targetRarityCanon) {
        const bpRarityCanon = getBlueprintRarityCanon(b);
        if (bpRarityCanon && bpRarityCanon !== targetRarityCanon) {
          pushRejection(b, `rarity_mismatch:${bpRarityCanon}!=${targetRarityCanon}`);
          continue;
        }
        if (!bpRarityCanon) {
          pushRejection(b, 'empty_bp_rarity');
          continue;
        }
      }
      out.push(b);
    }
    return out;
  };

  let multiBp = false;
  let artVariantResolved = null;
  let multiBpSamples = [];

  const selectBlueprintWithArtRules = (candidates) => {
    if (!candidates || candidates.length === 0) return null;

    // Rule 3a: Single blueprint for (expansion, baseNumber, canonicalRarity) -> ALWAYS select it
    if (candidates.length === 1) {
      const only = candidates[0];
      const onlyArt = isBlueprintExtended(only) ? 'extended' : 'standard';
      if ((reqArtExplicitStandard && onlyArt === 'extended') || (reqArtExplicitExtended && onlyArt === 'standard') || (!reqArtExplicitStandard && !reqArtExplicitExtended && onlyArt === 'extended')) {
        artVariantResolved = onlyArt;
      }
      return only;
    }

    // Rule 3b: >= 2 blueprints for the same (expansion, baseNumber, canonicalRarity)
    if (requestedBpId) {
      const byId = candidates.find(b => Number(b.id) === Number(requestedBpId));
      if (byId) return byId;
    }

    if (reqArtExplicitExtended) {
      const extBps = candidates.filter(b => isBlueprintExtended(b));
      if (extBps.length > 0) return extBps[0];
    }

    if (reqArtExplicitStandard) {
      const stdBps = candidates.filter(b => !isBlueprintExtended(b));
      if (stdBps.length > 0) return stdBps[0];
    }

    // Blind refresh / unset artVariant -> default to standard and signal multiBp=true
    const distinctArts = new Set(candidates.map(b => isBlueprintExtended(b) ? 'extended' : 'standard'));
    if (distinctArts.size >= 2) {
      multiBp = true;
      multiBpSamples = candidates.slice(0, 5).map(b => sampleCandidate(b, 'multi_bp_default_standard'));
    }
    const standardBps = candidates.filter(b => !isBlueprintExtended(b));
    return standardBps[0] || candidates[0];
  };

  let matchedBp = null;
  let rarityFallback = null;

  if (hasInvalidNumericOrEmptyRarity) {
    // Defensive guard for numeric ("2", "3") or empty card.rarity:
    // only accept if there is a single unambiguous blueprint match in the expansion.
    if (candidatePool.length > 0) {
      const eligible = candidatePool.filter(b => !hasDisallowedFrameOrArtModifier(b, card, { allowExtendedArt: true }));
      if (eligible.length === 1) {
        matchedBp = selectBlueprintWithArtRules(eligible);
        if (matchedBp) rarityFallback = 'invalid_numeric_rarity';
      } else if (eligible.length > 1) {
        for (const b of eligible) {
          pushRejection(b, 'ambiguous_invalid_numeric_rarity');
        }
      }
    }
  } else if (candidatePool.length > 0) {
    const rarityCandidates = filterByRarity(candidatePool);
    matchedBp = selectBlueprintWithArtRules(rarityCandidates);
    if (!matchedBp && targetRarityCanon) {
      // Fallback only if a single blueprint exposes no rarity at all
      const noRarityCandidates = candidatePool.filter(b =>
        !hasDisallowedFrameOrArtModifier(b, card, { allowExtendedArt: true }) &&
        !getBlueprintRarityCanon(b)
      );
      if (noRarityCandidates.length === 1) {
        matchedBp = selectBlueprintWithArtRules(noRarityCandidates);
        if (matchedBp) rarityFallback = 'unique_empty_bp_rarity';
      }
    }
  }

  if (!matchedBp) {
    const bpReason = candidatePool.length === 0 ? 'no_number_match' : 'filtered_by_rarity_or_modifier';
    const rejectionSamples = pickDiverseRejections(5);
    const fallbackSamples = rejectionSamples.length > 0
      ? rejectionSamples
      : blueprints.slice(0, 5).map(b => sampleCandidate(b, 'no_number_match'));
    const similarBlueprints = candidatePool.length === 0
      ? findSimilarBlueprints(blueprints, searchName, 2)
      : null;
    return {
      success: false,
      reason: `Blueprint "${card.englishName || card.name}" (${card.code || ''}) non trovato in ${exp.name}`,
      blueprintId: null,
      bpDebug: buildBpDebug({
        bpReason,
        exp,
        expBpCount: blueprints.length,
        numMatches: candidatePool.length,
        nameMatchesCount: nameMatchedBps.length,
        numMatchesCount: numMatchedBps.length,
        candidatesSample: fallbackSamples,
        rarityFallback,
        similarBlueprints
      })
    };
  }

  const matchedBpNum = extractBlueprintCollectorNumber(matchedBp);
  const matchedBpTitle = `${matchedBp.name || ''}${matchedBp.version ? ` (${matchedBp.version})` : ''}`.trim();

  let productsMap;
  try {
    productsMap = await fetchCardTrader(`/api/v2/marketplace/products?blueprint_id=${matchedBp.id}`);
  } catch (err) {
    return {
      success: false,
      reason: err.message,
      blueprintId: matchedBp.id,
      blueprintNum: matchedBpNum,
      blueprintTitle: matchedBpTitle,
      bpDebug: buildBpDebug({
        bpReason: 'api_error',
        exp,
        expBpCount: blueprints.length,
        numMatches: candidatePool.length,
        nameMatchesCount: nameMatchedBps.length,
        numMatchesCount: numMatchedBps.length,
        error: err.message
      })
    };
  }

  const items = (productsMap && (Array.isArray(productsMap) ? productsMap : productsMap[matchedBp.id])) || [];

  const bpFallbackPrice = Number(
    ((matchedBp.price_cents || matchedBp.trend_price_cents || 0) / 100) ||
    matchedBp.market_price ||
    0
  );

  if (items.length === 0) {
    const noListingsDebug = buildBpDebug({
      bpReason: 'no_listings',
      exp,
      expBpCount: blueprints.length,
      numMatches: candidatePool.length,
      nameMatchesCount: nameMatchedBps.length,
      numMatchesCount: numMatchedBps.length,
      rawCount: 0,
      afterCleanCount: 0
    });
    if (bpFallbackPrice > 0) {
      return {
        success: true,
        blueprintId: matchedBp.id,
        blueprintNum: matchedBpNum,
        blueprintTitle: matchedBpTitle,
        blueprintName: matchedBp.name,
        blueprintVersion: matchedBp.version,
        expansionName: exp.name,
        minPrice: Number(bpFallbackPrice.toFixed(2)),
        trendPrice: Number(bpFallbackPrice.toFixed(2)),
        confidence: 'low',
        editionMatched: true,
        editionMismatch: false,
        listingsCount: 0,
        matchedListingsCount: 0,
        filterLevel: `${card.rarity || 'Rarity'} - Blueprint trend`,
        note: "Prezzo stimato da blueprint CardTrader (0 inserzioni attive)",
        bpDebug: noListingsDebug
      };
    }
    return {
      success: true,
      blueprintId: matchedBp.id,
      blueprintNum: matchedBpNum,
      blueprintTitle: matchedBpTitle,
      blueprintName: matchedBp.name,
      expansionName: exp.name,
      minPrice: 0,
      trendPrice: 0,
      confidence: 'none',
      listingsCount: 0,
      matchedListingsCount: 0,
      note: "Nessuna inserzione attiva al momento su CardTrader",
      bpDebug: noListingsDebug
    };
  }

  const { prices, matchedCount, totalCount, afterCleanCount, filterLevel, editionMatched, editionMismatch, conditionTier } = extractFilteredCardTraderPrices(items, { ...card, blueprintVerified: true });

  if (prices.length === 0) {
    const filteredDebug = buildBpDebug({
      bpReason: 'filtered_out_listings',
      exp,
      expBpCount: blueprints.length,
      numMatches: candidatePool.length,
      nameMatchesCount: nameMatchedBps.length,
      numMatchesCount: numMatchedBps.length,
      rawCount: totalCount,
      afterCleanCount
    });
    if (bpFallbackPrice > 0) {
      return {
        success: true,
        blueprintId: matchedBp.id,
        blueprintNum: matchedBpNum,
        blueprintTitle: matchedBpTitle,
        blueprintName: matchedBp.name,
        blueprintVersion: matchedBp.version,
        expansionName: exp.name,
        minPrice: Number(bpFallbackPrice.toFixed(2)),
        trendPrice: Number(bpFallbackPrice.toFixed(2)),
        confidence: 'low',
        editionMatched: false,
        editionMismatch: false,
        listingsCount: totalCount,
        matchedListingsCount: 0,
        filterLevel: `${card.rarity || 'Rarity'} - Blueprint trend`,
        bpDebug: filteredDebug
      };
    }
    return {
      success: false,
      reason: "Nessun prezzo valido trovato tra le inserzioni per la rarità richiesta",
      blueprintId: matchedBp.id,
      blueprintNum: matchedBpNum,
      blueprintTitle: matchedBpTitle,
      filterLevel,
      listingsCount: totalCount,
      matchedListingsCount: 0,
      bpDebug: filteredDebug
    };
  }

  const stats = computeRobustCardTraderStats(prices);

  return {
    success: true,
    blueprintId: matchedBp.id,
    blueprintNum: matchedBpNum,
    blueprintTitle: matchedBpTitle,
    blueprintName: matchedBp.name,
    blueprintVersion: matchedBp.version,
    expansionName: exp.name,
    ...(artVariantResolved ? { artVariantResolved } : {}),
    minPrice: Number(stats.minPrice.toFixed(2)),
    trendPrice: Number(stats.trendPrice.toFixed(2)),
    confidence: stats.confidence,
    editionMatched,
    editionMismatch,
    conditionTier,
    listingsCount: totalCount,
    matchedListingsCount: matchedCount,
    filterLevel: filterLevel,
    allPrices: stats.cleanPrices,
    bpDebug: buildBpDebug({
      bpReason: multiBp ? 'multi_bp_default_standard' : 'ok',
      exp,
      expBpCount: blueprints.length,
      numMatches: candidatePool.length,
      nameMatchesCount: nameMatchedBps.length,
      numMatchesCount: numMatchedBps.length,
      rawCount: totalCount,
      afterCleanCount,
      multiBp,
      artVariantResolved,
      rarityFallback,
      candidatesSample: multiBpSamples
    })
  };
}

// Convert JSON cards back to the exact format of Listino_Prezzi_Yugioh_Cardmarket_CardTrader.csv
function convertCardsToCsv(cards) {
  const header = "N�;Nome Carta;Espansione;Codice Carta;Rarit�;Edizione / Artwork;Lingua;Stato / Condizione;Cardmarket Min (�);Cardmarket Trend (�);CardTrader Min (�);CardTrader Trend (�);eBay Min (�);eBay Trend (�);Note;Gioco";
  
  let totalCmMin = 0;
  let totalCmTrend = 0;
  let totalCtMin = 0;
  let totalCtTrend = 0;
  let totalEbMin = 0;
  let totalEbTrend = 0;

  const rows = cards.map((card, idx) => {
    const num = card.num || (idx + 1);
    const cmMin = Number(card.cmMin) || 0;
    const cmTrend = Number(card.cmTrend) || 0;
    const ctMin = Number(card.ctMin) || 0;
    const ctTrend = Number(card.ctTrend) || 0;
    const ebMin = Number(card.ebMin) || (ctMin * 0.98);
    const ebTrend = Number(card.ebTrend) || (ctTrend * 1.02);

    totalCmMin += cmMin;
    totalCmTrend += cmTrend;
    totalCtMin += ctMin;
    totalCtTrend += ctTrend;
    totalEbMin += ebMin;
    totalEbTrend += ebTrend;

    return [
      num,
      `"${(card.name || '').replace(/"/g, '""')}"`,
      `"${(card.expansion || '').replace(/"/g, '""')}"`,
      `"${(card.code || '').replace(/"/g, '""')}"`,
      `"${(card.rarity || '').replace(/"/g, '""')}"`,
      `"${(card.edition || '').replace(/"/g, '""')}"`,
      `"${(card.language || '').replace(/"/g, '""')}"`,
      `"${(card.condition || '').replace(/"/g, '""')}"`,
      formatNumberToCsv(cmMin),
      formatNumberToCsv(cmTrend),
      formatNumberToCsv(ctMin),
      formatNumberToCsv(ctTrend),
      formatNumberToCsv(ebMin),
      formatNumberToCsv(ebTrend),
      `"${(card.notes || '').replace(/"/g, '""')}"`,
      `"${(card.game || 'yugioh').replace(/"/g, '""')}"`
    ].join(';');
  });

  const totalRow = [
    "",
    `TOTALE LOTTO (${cards.length} Carte)`,
    "-", "-", "-", "-", "-", "-",
    formatNumberToCsv(totalCmMin),
    formatNumberToCsv(totalCmTrend),
    formatNumberToCsv(totalCtMin),
    formatNumberToCsv(totalCtTrend),
    formatNumberToCsv(totalEbMin),
    formatNumberToCsv(totalEbTrend),
    "Totale valore lotto completo sincronizzato da CardVault TCG",
    ""
  ].join(';');

  return "\uFEFF" + header + '\r\n' + rows.join('\r\n') + '\r\n\r\n' + totalRow + '\r\n';
}

// In-memory portfolio cache hydrated from Turso at startup + write-through async persistence
let portfolioCache = {
  cards: [],
  wants: [],
  version: 0,
  lastUpdated: new Date().toLocaleString("it-IT"),
  lastUpdatedIso: new Date().toISOString()
};
let tursoBootHydrated = false;

function isTursoConfigured() {
  return Boolean((process.env.TURSO_DATABASE_URL || '').trim());
}

async function hydrateProviderTokensFromDb() {
  try {
    if (!CARDTRADER_TOKEN) {
      const savedCt = await dbClient.getKv('cardtrader_token');
      if (typeof savedCt === 'string' && savedCt.trim()) {
        CARDTRADER_TOKEN = savedCt.trim();
      }
    }
    if (!JUSTTCG_API_KEY) {
      const savedJt = await dbClient.getKv('justtcg_api_key');
      if (typeof savedJt === 'string' && savedJt.trim()) {
        JUSTTCG_API_KEY = savedJt.trim();
      }
    }
  } catch (e) {}
}

async function loadStateFromTurso() {
  const isoNow = new Date().toISOString();
  try {
    const fromDb = await dbClient.loadPortfolio();
    const tursoCards = Array.isArray(fromDb?.cards) ? fromDb.cards : [];
    const tursoWants = Array.isArray(fromDb?.wants) ? fromDb.wants : [];

    if (tursoCards.length > 0) {
      tursoCards.forEach(c => { if (!c.updatedAt) c.updatedAt = isoNow; });
      tursoWants.forEach(w => { if (!w.updatedAt) w.updatedAt = isoNow; });
      portfolioCache = {
        cards: tursoCards,
        wants: tursoWants,
        version: Number(fromDb?.version) || Date.now(),
        lastUpdated: fromDb?.lastUpdated || new Date().toLocaleString("it-IT"),
        lastUpdatedIso: fromDb?.lastUpdatedIso || isoNow
      };
      tursoBootHydrated = true;
      console.log(`[Turso Boot] Caricate ${tursoCards.length} carte da Turso`);
      return portfolioCache;
    }

    // Lettura da Turso riuscita, ma DB cloud vuoto (0 carte)
    tursoBootHydrated = true;
    let explicitlyEmpty = false;
    try {
      const resetFlag = await dbClient.getKv('portfolio_explicitly_empty');
      explicitlyEmpty = Boolean(resetFlag && resetFlag.empty === true);
    } catch (_) {}

    if (fromDb && (tursoWants.length > 0 || explicitlyEmpty || Number(fromDb.version) > 0)) {
      tursoWants.forEach(w => { if (!w.updatedAt) w.updatedAt = isoNow; });
      portfolioCache = {
        cards: [],
        wants: tursoWants,
        version: Number(fromDb.version) || 1,
        lastUpdated: fromDb.lastUpdated || new Date().toLocaleString("it-IT"),
        lastUpdatedIso: fromDb.lastUpdatedIso || isoNow
      };
      console.log('[Turso Boot] DB vuoto o svuotato esplicitamente (0 carte): nessun seed iniziale ricaricato.');
      return portfolioCache;
    }
  } catch (e) {
    console.error('[Turso Boot] Errore caricamento da Turso:', e.message);
    if (isTursoConfigured()) {
      tursoBootHydrated = false;
      console.warn('[Turso Boot] Lettura iniziale da Turso fallita: blocco di sicurezza anti-sovrascrittura attivo (tursoBootHydrated = false).');
    }
  }

  // Fallback read-only a cards-data.js se il DB cloud è ancora vuoto o non raggiungibile al boot
  try {
    const cardsData = require('./cards-data.js');
    const cards = (cardsData.DEFAULT_CARDS || []).map(c => ({ ...c, updatedAt: c.updatedAt || isoNow }));
    const wants = (cardsData.DEFAULT_WANTS || []).map(w => ({ ...w, updatedAt: w.updatedAt || isoNow }));
    portfolioCache = {
      cards,
      wants,
      version: 0,
      lastUpdated: new Date().toLocaleString("it-IT"),
      lastUpdatedIso: isoNow
    };
  } catch (e) {
    portfolioCache = {
      cards: [],
      wants: [],
      version: 0,
      lastUpdated: new Date().toLocaleString("it-IT"),
      lastUpdatedIso: isoNow
    };
  }
  return portfolioCache;
}

const hydratePortfolioFromDb = loadStateFromTurso;

function getCardUniqueKey(card) {
  if (!card || typeof card !== 'object') return '';
  const code = String(card.code || '').trim().toUpperCase();
  const name = String(card.name || card.englishName || '').trim().toLowerCase();
  const expansion = String(card.expansion || card.setCode || '').trim().toLowerCase();
  const language = String(card.language || 'Italiano (ITA)').trim().toLowerCase();
  const finishOrRarity = String(card.finish || card.rarity || '').trim().toLowerCase();
  if (code || name) {
    return `${code || name}|${expansion}|${language}|${finishOrRarity}`;
  }
  if (card.id !== undefined && card.id !== null) return `id:${card.id}`;
  return '';
}

function mergeCardsNonDestructive(existingCards, incomingCards, isoNow) {
  const mergedMap = new Map();
  const order = [];

  const upsertIntoMap = (card, isIncoming) => {
    const key = getCardUniqueKey(card);
    if (!key) return;
    if (!mergedMap.has(key)) {
      mergedMap.set(key, { ...card, updatedAt: card.updatedAt || isoNow });
      order.push(key);
      return;
    }
    if (!isIncoming) return;
    const prev = mergedMap.get(key);
    const prevTs = prev.updatedAt ? Date.parse(prev.updatedAt) : 0;
    const nextTs = card.updatedAt ? Date.parse(card.updatedAt) : Date.parse(isoNow);
    if (!Number.isFinite(prevTs) || !Number.isFinite(nextTs) || nextTs >= prevTs) {
      mergedMap.set(key, {
        ...prev,
        ...card,
        id: prev.id ?? card.id,
        num: prev.num ?? card.num,
        updatedAt: card.updatedAt || isoNow
      });
    }
  };

  (existingCards || []).forEach(c => upsertIntoMap(c, false));
  (incomingCards || []).forEach(c => upsertIntoMap(c, true));

  return order.map(k => mergedMap.get(k));
}

// Centralized atomic persistence to in-memory cache + Turso cloud DB
async function saveAllStores(cards, wants, lastUpdated, options = {}) {
  const ts = lastUpdated || new Date().toLocaleString("it-IT");
  const isoNow = new Date().toISOString();

  const existingPortfolio = portfolioCache;
  const existingVersion = Number(existingPortfolio?.version) || 0;
  const existingIsoMs = existingPortfolio?.lastUpdatedIso ? Date.parse(existingPortfolio.lastUpdatedIso) : 0;
  const clientIsoMs = options.clientLastUpdatedIso ? Date.parse(options.clientLastUpdatedIso) : 0;
  const clientVersion = options.clientVersion !== undefined && options.clientVersion !== null
    ? Number(options.clientVersion)
    : null;

  const isStaleVersion = clientVersion !== null && Number.isFinite(clientVersion) && existingVersion > 0 && clientVersion < existingVersion;
  const isStaleTimestamp = Number.isFinite(clientIsoMs) && clientIsoMs > 0 && Number.isFinite(existingIsoMs) && existingIsoMs > 0 && clientIsoMs < existingIsoMs;
  const wouldShrinkWithoutForce = Array.isArray(existingPortfolio?.cards) && Array.isArray(cards) && cards.length < existingPortfolio.cards.length && !options.allowShrink && !options.forceReplace;

  if ((isStaleVersion || isStaleTimestamp) && !options.forceReplace && options.mode === 'strict') {
    console.warn(`[Turso Sync] Payload obsoleto rifiutato (clientVersion=${clientVersion}, serverVersion=${existingVersion}).`);
    return {
      ...existingPortfolio,
      tursoSynced: true,
      rejectedStale: true
    };
  }

  const existingCardMap = new Map();
  if (existingPortfolio && Array.isArray(existingPortfolio.cards)) {
    existingPortfolio.cards.forEach(c => {
      if (c.id !== undefined && c.id !== null) existingCardMap.set(`id:${c.id}`, c);
      if (c.code) existingCardMap.set(`code:${c.code.toUpperCase().trim()}`, c);
    });
  }

  // Ensure each card has an updatedAt timestamp
  const processedIncomingCards = (cards || []).map(card => {
    let cardUpdatedAt = card.updatedAt;
    if (!cardUpdatedAt) {
      const existing = (card.id !== undefined && existingCardMap.get(`id:${card.id}`)) ||
                       (card.code && existingCardMap.get(`code:${card.code.toUpperCase().trim()}`));
      cardUpdatedAt = (existing && existing.updatedAt) ? existing.updatedAt : isoNow;
    }
    return {
      ...card,
      updatedAt: cardUpdatedAt
    };
  });

  const shouldMerge = !options.forceReplace && (options.mode === 'merge' || isStaleVersion || isStaleTimestamp || wouldShrinkWithoutForce);
  const finalCards = shouldMerge
    ? mergeCardsNonDestructive(existingPortfolio?.cards || [], processedIncomingCards, isoNow)
    : processedIncomingCards;

  // If wants not passed, preserve existing
  const finalWants = wants !== undefined && wants !== null
    ? wants
    : (existingPortfolio?.wants || []);

  const existingWantMap = new Map();
  if (existingPortfolio && Array.isArray(existingPortfolio.wants)) {
    existingPortfolio.wants.forEach(w => {
      if (w.id !== undefined && w.id !== null) existingWantMap.set(`id:${w.id}`, w);
      if (w.code) existingWantMap.set(`code:${w.code.toUpperCase().trim()}`, w);
    });
  }

  const processedWants = (finalWants || []).map(want => {
    let wantUpdatedAt = want.updatedAt;
    if (!wantUpdatedAt) {
      const existing = (want.id !== undefined && existingWantMap.get(`id:${want.id}`)) ||
                       (want.code && existingWantMap.get(`code:${want.code.toUpperCase().trim()}`));
      wantUpdatedAt = (existing && existing.updatedAt) ? existing.updatedAt : isoNow;
    }
    return {
      ...want,
      updatedAt: wantUpdatedAt
    };
  });

  const nextVersion = Math.max(existingVersion + 1, Date.now());
  const portfolioData = {
    cards: finalCards,
    wants: processedWants,
    version: nextVersion,
    lastUpdated: ts,
    lastUpdatedIso: isoNow
  };

  return syncToTurso(portfolioData, options);
}

async function syncToTurso(portfolioData, options = {}) {
  const isoNow = portfolioData.lastUpdatedIso || new Date().toISOString();
  const tursoConfigured = isTursoConfigured();

  // Blocco di sicurezza anti-sovrascrittura: se le variabili Turso sono configurate
  // ma la lettura iniziale è fallita, vieta di sovrascrivere Turso con il seed locale
  // finché una lettura da Turso non va a buon fine.
  if (tursoConfigured && !tursoBootHydrated) {
    try {
      const probeDb = await dbClient.loadPortfolio();
      tursoBootHydrated = true;
      const remoteCards = Array.isArray(probeDb?.cards) ? probeDb.cards : [];
      if (remoteCards.length > portfolioData.cards.length && !options.allowShrink) {
        const mergedCards = mergeCardsNonDestructive(remoteCards, portfolioData.cards, isoNow);
        console.log(`[Turso Sync] Recupero lettura riuscito: unite ${remoteCards.length} carte Turso con ${portfolioData.cards.length} locali -> ${mergedCards.length} carte.`);
        portfolioData = {
          ...portfolioData,
          cards: mergedCards
        };
      }
    } catch (probeErr) {
      console.error('[Turso Sync] Scrittura bloccata: tursoBootHydrated=false e lettura di verifica fallita. Evitata sovrascrittura del DB cloud:', probeErr.message);
      return {
        ...portfolioData,
        tursoSynced: false,
        blockedBySafetyLock: true,
        tursoError: `Blocco sicurezza anti-sovrascrittura attivo (lettura Turso fallita: ${probeErr.message})`
      };
    }
  } else {
    // Verifica sempre se Turso ha più carte della memoria locale prima di scrivere
    try {
      const remoteDb = await dbClient.loadPortfolio();
      const remoteCards = Array.isArray(remoteDb?.cards) ? remoteDb.cards : [];
      if (remoteCards.length > portfolioData.cards.length && !options.allowShrink) {
        const mergedCards = mergeCardsNonDestructive(remoteCards, portfolioData.cards, isoNow);
        console.warn(`[Turso Sync] Turso contiene ${remoteCards.length} carte (> ${portfolioData.cards.length} locali): merge non distruttivo -> ${mergedCards.length} carte.`);
        portfolioData = {
          ...portfolioData,
          cards: mergedCards
        };
      }
    } catch (checkErr) {
      console.warn('[Turso Sync] Verifica conteggio Turso pre-scrittura non riuscita:', checkErr.message);
      if (tursoConfigured && !options.forceReplace) {
        return {
          ...portfolioData,
          tursoSynced: false,
          tursoError: `Verifica conteggio Turso fallita: ${checkErr.message}`
        };
      }
    }
  }

  let lastTursoErr = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await dbClient.savePortfolio(portfolioData, { replace: true });
      portfolioCache = portfolioData;
      console.log(`[Turso Sync] Salvataggio completato (tentativo ${attempt}): ${portfolioData.cards.length} carte e ${portfolioData.wants.length} wants persistiti su Turso (v${portfolioData.version}).`);
      return {
        ...portfolioData,
        tursoSynced: true
      };
    } catch (err) {
      lastTursoErr = err;
      console.error(`[Turso Sync] Errore scrittura su Turso (tentativo ${attempt}/2):`, err.message);
      if (attempt < 2) {
        await new Promise(r => setTimeout(r, 400));
      }
    }
  }

  return {
    ...portfolioData,
    tursoSynced: false,
    tursoError: lastTursoErr ? lastTursoErr.message : 'Errore sconosciuto scrittura Turso'
  };
}


// Parse raw CSV string to card array
function parseCsvCards(csvText) {
  if (!csvText) return [];
  const lines = csvText.split(/\r?\n/).filter(line => line.trim() !== "");
  if (lines.length < 2) return [];

  const separator = lines[0].includes(";") ? ";" : ",";
  const cards = [];

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith(";TOTALE")) continue;

    const tokens = [];
    let cur = "";
    let insideQuote = false;

    for (let charIndex = 0; charIndex < line.length; charIndex++) {
      const char = line[charIndex];
      if (char === '"') {
        insideQuote = !insideQuote;
      } else if (char === separator && !insideQuote) {
        tokens.push(cur.trim().replace(/^"|"$/g, "").replace(/""/g, '"'));
        cur = "";
      } else {
        cur += char;
      }
    }
    tokens.push(cur.trim().replace(/^"|"$/g, "").replace(/""/g, '"'));

    if (tokens.length >= 4 && tokens[1]) {
      const parsePrice = (str) => {
        if (!str) return 0;
        const cleaned = str.replace(/[^0-9,.-]/g, "").replace(",", ".");
        return parseFloat(cleaned) || 0;
      };

      const cmMin = parsePrice(tokens[8]);
      const cmTrend = parsePrice(tokens[9]);
      const ctMin = parsePrice(tokens[10]);
      const ctTrend = parsePrice(tokens[11]);
      const ebMin = parsePrice(tokens[12]) || parseFloat((cmMin * 1.02).toFixed(2));
      const ebTrend = parsePrice(tokens[13]) || parseFloat((cmTrend * 1.02).toFixed(2));

                  cards.push({
        id: parseInt(tokens[0]) || i,
        num: parseInt(tokens[0]) || i,
        name: tokens[1] || "Sconosciuta",
        englishName: tokens[1] || "Sconosciuta",
        expansion: tokens[2] || "",
        code: tokens[3] || "",
        rarity: tokens[4] || "Rare",
        edition: tokens[5] || "",
        language: tokens[6] || "Italiano (ITA)",
        condition: tokens[7] || "Near Mint",
        cmMin, cmTrend, ctMin, ctTrend, ebMin, ebTrend,
        baseCmMin: cmMin, baseCmTrend: cmTrend,
        baseCtMin: ctMin, baseCtTrend: ctTrend,
        baseEbMin: ebMin, baseEbTrend: ebTrend,
        trendStatus: (cmTrend > cmMin * 1.15) ? "up" : "stable",
        trendPct: (cmTrend > cmMin) ? parseFloat(((cmTrend - cmMin) / cmMin * 10).toFixed(1)) : 0,
        notes: tokens[14] || "",
        updatedAt: new Date().toISOString()
      });
    }
  }
  return cards;
}

// Retrieve portfolio state from in-memory cache hydrated from Turso
function getStoredPortfolio() {
  return {
    cards: Array.isArray(portfolioCache.cards) ? portfolioCache.cards.slice() : [],
    wants: Array.isArray(portfolioCache.wants) ? portfolioCache.wants.slice() : [],
    version: Number(portfolioCache.version) || 0,
    lastUpdated: portfolioCache.lastUpdated || new Date().toLocaleString("it-IT"),
    lastUpdatedIso: portfolioCache.lastUpdatedIso || new Date().toISOString()
  };
}


// ==========================================
// YGOPRODECK & JUSTTCG MULTI-MARKETPLACE ENGINE
// ==========================================

function normalizeRarity(r) {
  const s = (r || '').toLowerCase().trim();
  if (s.includes('ghost')) return 'ghost rare';
  if (s.includes('starlight')) return 'starlight rare';
  if (s.includes('quarter century') || s.includes('qcr')) return 'quarter century secret rare';
  if (s.includes('ultimate') || s.includes('utr')) return 'ultimate rare';
  if (s.includes('prismatic collector')) return 'prismatic collectors rare';
  if (s.includes('collector') || s.includes('pcr')) return 'collectors rare';
  if (s.includes('platinum secret')) return 'platinum secret rare';
  if (s.includes('prismatic secret')) return 'prismatic secret rare';
  if (s.includes('prismatic ultimate')) return 'prismatic ultimate rare';
  if (s.includes('secret')) return 'secret rare';
  if (s.includes('ultra')) return 'ultra rare';
  if (s.includes('super')) return 'super rare';
  if (s.includes('common') || s.includes('short')) return 'common';
  if (s.includes('rare')) return 'rare';
  return s;
}

function cleanCardNameForYgo(name) {
  return (name || '')
    .replace(/\s*\(V\.\d+\)/gi, '')
    .replace(/\s*Alternate Art.*/gi, '')
    .replace(/l'Invocatore/gi, 'the Invoker')
    .replace(/\/Assault Mode/gi, '/Assault Mode')
    .trim();
}

function fetchYgoProDeck(card) {
  return new Promise((resolve) => {
    const rawName = card.englishName || card.name;
    const cleanName = cleanCardNameForYgo(rawName);
    const url = 'https://db.ygoprodeck.com/api/v7/cardinfo.php?name=' + encodeURIComponent(cleanName);

    const req = https.get(url, { headers: { 'User-Agent': 'CardVault-TCG/2.0' } }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => {
        try {
          const j = JSON.parse(d);
          if (j.data && j.data.length > 0) {
            const ygo = j.data[0];
            const img = ygo.card_images && ygo.card_images[0] ? ygo.card_images[0] : {};
            const prices = ygo.card_prices && ygo.card_prices[0] ? ygo.card_prices[0] : {};
            resolve({
              success: true,
              passcode: ygo.id ? String(ygo.id).replace(/\D/g, '').padStart(8, '0') : '',
              imageUrl: img.image_url_small || img.image_url || null,
              imageUrlLarge: img.image_url || null,
              imageUrlCropped: img.image_url_cropped || null,
              ygoprodeckUrl: ygo.ygoprodeck_url || ('https://ygoprodeck.com/card/' + encodeURIComponent(ygo.name.toLowerCase().replace(/[^a-z0-9]+/g, '-'))),
              cardType: ygo.type || '',
              race: ygo.race || '',
              attribute: ygo.attribute || '',
              atk: ygo.atk,
              def: ygo.def,
              level: ygo.level || ygo.linkval,
              archetype: ygo.archetype || '',
              desc: ygo.desc || '',
              prices: {
                cardmarketFloor: parseFloat(prices.cardmarket_price) || 0,
                tcgplayer: parseFloat(prices.tcgplayer_price) || 0,
                ebay: parseFloat(prices.ebay_price) || 0,
                amazon: parseFloat(prices.amazon_price) || 0
              }
            });
          } else {
            // Fallback to fuzzy search
            const fuzzyUrl = 'https://db.ygoprodeck.com/api/v7/cardinfo.php?fname=' + encodeURIComponent(cleanName.split(' ')[0]);
            https.get(fuzzyUrl, { headers: { 'User-Agent': 'CardVault-TCG/2.0' } }, fres => {
              let fd = '';
              fres.on('data', c => fd += c);
              fres.on('end', () => {
                try {
                  const fj = JSON.parse(fd);
                  if (fj.data && fj.data.length > 0) {
                    const ygo = fj.data[0];
                    const img = ygo.card_images && ygo.card_images[0] ? ygo.card_images[0] : {};
                    resolve({
                      success: true,
                      passcode: ygo.id ? String(ygo.id).replace(/\D/g, '').padStart(8, '0') : '',
                      imageUrl: img.image_url_small || img.image_url || null,
                      imageUrlLarge: img.image_url || null,
                      imageUrlCropped: img.image_url_cropped || null,
                      cardType: ygo.type || '',
                      desc: ygo.desc || '',
                      prices: {}
                    });
                  } else {
                    resolve({ success: false, reason: 'Carta non trovata su YGOPRODeck' });
                  }
                } catch(e) {
                  resolve({ success: false, reason: e.message });
                }
              });
            }).on('error', () => resolve({ success: false, reason: 'Network error fuzzy' }));
          }
        } catch(e) {
          resolve({ success: false, reason: e.message });
        }
      });
    });

    req.on('error', e => resolve({ success: false, reason: e.message }));
    req.setTimeout(8000, () => {
      req.destroy();
      resolve({ success: false, reason: 'Timeout richiesta YGOPRODeck' });
    });
  });
}

// JustTCG API Request Helper with Monthly Quota Tracking (1000 Calls/Month)
function fetchJustTcgPrice(card, apiKey) {
  return new Promise((resolve) => {
    const key = getJustTcgApiKey(apiKey);
    if (!key) {
      return resolve({ success: false, reason: 'Nessuna API Key JustTCG configurata' });
    }

    const usage = loadJustTcgUsage();
    if (usage.count >= usage.monthlyLimit) {
      return resolve({
        success: false,
        quotaExceeded: true,
        reason: `Limite mensile JustTCG raggiunto (${usage.count}/${usage.monthlyLimit} richieste). Riprova dopo il ${getNextResetDateStr()}.`
      });
    }

    // Registra la chiamata API nel contatore mensile
    recordJustTcgCall();

    const cardCode = (card.code || '').toUpperCase().trim();
    const cardName = card.englishName || card.name;
    const cleanName = cleanCardNameForYgo(cardName);
    
    let gameParam = 'yugioh';
    if (card.game) {
       if (card.game === 'magic') gameParam = 'mtg';
       else if (card.game === 'pokemon') gameParam = 'pokemon';
       else if (card.game === 'riftbound') gameParam = 'riftbound';
       else gameParam = card.game;
    }
    
    const url = `https://api.justtcg.com/v1/cards?q=${encodeURIComponent(cleanName)}&game=${gameParam}`;

    console.log(`[JustTCG API Call #${usage.count + 1}] Ricerca: "${cleanName}" (${cardCode}) per gioco ${gameParam}`);

    const req = https.get(url, {
      headers: {
        'x-api-key': key,
        'User-Agent': 'CardVault-TCG/2.0'
      }
    }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => {
        try {
          const j = JSON.parse(d);
          if (j.data && Array.isArray(j.data) && j.data.length > 0) {
            const cardCode = (card.code || '').toUpperCase().trim();
            const baseCode = cardCode.replace(/-IT/i, '-EN').replace(/-[A-Z]{2}/, '-EN');
            const targetRarity = normalizeRarity(card.rarity);
            const targetExp = cleanStr(card.expansion);

            // Hierarchical Scoring Matcher (Codice + Rarità + Espansione)
            let match = null;
            let bestScore = -1;

            for (const item of j.data) {
              let score = 0;
              const itemNum = (item.number || '').toUpperCase().trim();
              const itemRarity = normalizeRarity(item.rarity || item.name);
              const itemExp = cleanStr(item.set_name);
              const itemName = (item.name || '').toLowerCase();

              // 1. Corrispondenza Codice / Numero Carta
              if (itemNum) {
                if (itemNum === cardCode || itemNum === baseCode) {
                  score += 50;
                } else if (cardCode.includes(itemNum) || itemNum.includes(baseCode)) {
                  score += 35;
                }
              }

              // 2. Corrispondenza Rarità (Cruciale per Ghost, Ultimate, QCR, Secret)
              if (targetRarity) {
                if (itemRarity === targetRarity || itemName.includes(targetRarity) || (item.rarity && item.rarity.toLowerCase().includes(targetRarity))) {
                  score += 45;
                } else if (targetRarity.includes(itemRarity) && itemRarity.length > 3) {
                  score += 25;
                } else {
                  // Forte penalità se la carta è Ghost/Ultimate/QCR/Secret e l'item è Common/Ultra/Super
                  score -= 25;
                }
              }

              // 3. Corrispondenza Espansione
              if (targetExp && itemExp) {
                if (itemExp === targetExp || itemExp.includes(targetExp) || targetExp.includes(itemExp)) {
                  score += 25;
                }
              }

              if (score > bestScore) {
                bestScore = score;
                match = item;
              }
            }

            // Safety threshold: se il punteggio è troppo basso, non sovrascrivere
            if (bestScore < 30) {
              match = null;
            }

            if (match && match.variants && match.variants.length > 0) {
                            // Mapping condizioni CardVault -> JustTCG (TCGPlayer)
              const targetCondName = (card.condition || 'Near Mint').toLowerCase();
              let targetTcgConds = [];
              if (targetCondName.includes('near') || targetCondName === 'nm') targetTcgConds = ['Near Mint'];
              else if (targetCondName.includes('slight') || targetCondName.includes('light') || targetCondName.includes('lp') || targetCondName.includes('sp')) targetTcgConds = ['Lightly Played', 'Near Mint'];
              else if (targetCondName.includes('moderat') || targetCondName.includes('mp')) targetTcgConds = ['Moderately Played', 'Lightly Played', 'Near Mint'];
              else if (targetCondName.includes('play') || targetCondName.includes('pl')) targetTcgConds = ['Heavily Played', 'Moderately Played', 'Lightly Played', 'Near Mint'];
              else if (targetCondName.includes('poor') || targetCondName.includes('damag')) targetTcgConds = ['Damaged', 'Heavily Played'];
              else targetTcgConds = ['Near Mint'];

              const is1st = (card.edition || '').toLowerCase().includes('1');
              let nmVar = null;

              // Cerca combinazione Esatta Condizione + Edizione
              for (const tc of targetTcgConds) {
                 nmVar = match.variants.find(v => v.condition === tc && (is1st ? (v.printing === '1st Edition' || v.id.includes('1st-edition')) : true));
                 if (nmVar) break;
              }
              
              // Fallback senza vincolo di Edizione
              if (!nmVar && is1st) { 
                 for (const tc of targetTcgConds) {
                    nmVar = match.variants.find(v => v.condition === tc);
                    if (nmVar) break;
                 }
              }
              
              // Fallback ultima spiaggia
              if (!nmVar && match.variants.length > 0) {
                 nmVar = match.variants[0];
              }

              const priceUsd = Number(nmVar.price) || Number(nmVar.avgPrice) || 0;
              const avgUsd = Number(nmVar.avgPrice) || Number(nmVar.avgPrice30d) || (priceUsd > 0 ? priceUsd * 1.12 : 0);

              const priceEuro = priceUsd > 0 ? parseFloat((priceUsd * 0.92).toFixed(2)) : 0;
              const trendEuro = avgUsd > 0 ? parseFloat((avgUsd * 0.92).toFixed(2)) : (priceEuro > 0 ? parseFloat((priceEuro * 1.15).toFixed(2)) : 0);

              const stats = getJustTcgUsageStats();
              console.log(`[JustTCG Result] Trovata "${match.name}" (${match.number} - ${match.rarity}) -> Min €${priceEuro} | Trend €${trendEuro} [Chiamate usate: ${stats.count}/${stats.monthlyLimit}]`);

              resolve({
                success: true,
                cardName: match.name,
                setNumber: match.number,
                rarity: match.rarity,
                cmMin: priceEuro,
                cmTrend: trendEuro,
                tcgMin: priceUsd,
                tcgTrend: parseFloat((avgUsd).toFixed(2)),
                usage: stats
              });
              return;
            }
          }
          console.log(`[JustTCG] Nessun prezzo trovato per "${cleanName}"`);
          resolve({ success: false, reason: 'Nessun prezzo valido trovato da JustTCG', usage: getJustTcgUsageStats() });
        } catch(e) {
          console.error('[JustTCG Parse Error]', e.message);
          resolve({ success: false, reason: e.message, usage: getJustTcgUsageStats() });
        }
      });
    });

    req.on('error', e => {
      console.error('[JustTCG Network Error]', e.message);
      resolve({ success: false, reason: e.message, usage: getJustTcgUsageStats() });
    });
    req.setTimeout(8000, () => {
      req.destroy();
      resolve({ success: false, reason: 'Timeout richiesta JustTCG', usage: getJustTcgUsageStats() });
    });
  });
}

// Combined Multi-Marketplace Sync
async function fetchMultiMarketplaceCard(card, justTcgKey) {
  const rawGame = String(card?.gameId || card?.game || 'yugioh').trim().toLowerCase();
  const isYugioh = rawGame === 'yugioh' || rawGame === 'yu-gi-oh' || rawGame === 'ygo';
  const ygoRes = isYugioh ? await fetchYgoProDeck(card) : { success: false };
  let updated = { ...card };
  let logItem = {
    cardName: card.name,
    code: card.code,
    sources: []
  };

  if (ygoRes.success) {
    updated.imageUrl = ygoRes.imageUrl || updated.imageUrl;
    updated.imageUrlLarge = ygoRes.imageUrlLarge || updated.imageUrlLarge;
    updated.imageUrlCropped = ygoRes.imageUrlCropped || updated.imageUrlCropped;
    updated.cardType = ygoRes.cardType || updated.cardType;
    updated.desc = ygoRes.desc || updated.desc;
    updated.archetype = ygoRes.archetype || updated.archetype;
    updated.atk = ygoRes.atk !== undefined ? ygoRes.atk : updated.atk;
    updated.def = ygoRes.def !== undefined ? ygoRes.def : updated.def;
    updated.level = ygoRes.level !== undefined ? ygoRes.level : updated.level;
    updated.attribute = ygoRes.attribute || updated.attribute;

    logItem.sources.push('YGOPRODeck (Immagine HD & Dati)');

    // Store YGOPRODeck canonical URL and metadata
    if (ygoRes.ygoprodeckUrl) {
      updated.ygoprodeckUrl = ygoRes.ygoprodeckUrl;
    }
    // Only update eBay price from generic floor IF the card is a low-value common/bulk card (< 3 EUR)
    // to avoid overwriting high-value vintage/foil printings with 0.99$ generic reprint prices
    if (ygoRes.prices && ygoRes.prices.ebay > 0) {
      const ebEuro = parseFloat((ygoRes.prices.ebay * 0.92).toFixed(2));
      if (ebEuro > 0 && (!updated.ebMin || updated.ebMin <= 3.00)) {
        logItem.oldEbMin = updated.ebMin;
        logItem.newEbMin = ebEuro;
        updated.ebMin = ebEuro;
        updated.ebTrend = parseFloat((ebEuro * 1.2).toFixed(2));
        updated.baseEbMin = ebEuro;
        updated.baseEbTrend = updated.ebTrend;
        logItem.sources.push('eBay Base Floor');
      }
    }
  }

  // Try JustTCG if configured
  const key = getJustTcgApiKey(justTcgKey);
  let justUsage = null;
  if (key) {
    const justRes = await fetchJustTcgPrice(card, key);
    if (justRes.usage) justUsage = justRes.usage;
    if (justRes.success) {
      if (justRes.cmMin > 0) {
        logItem.oldCmMin = updated.cmMin;
        logItem.newCmMin = justRes.cmMin;
        updated.cmMin = justRes.cmMin;
        updated.baseCmMin = justRes.cmMin;
        logItem.sources.push(`JustTCG Cardmarket Min €${justRes.cmMin}`);
      }
      if (justRes.cmTrend > 0) {
        logItem.oldCmTrend = updated.cmTrend;
        logItem.newCmTrend = justRes.cmTrend;
        updated.cmTrend = justRes.cmTrend;
        updated.baseCmTrend = justRes.cmTrend;
        logItem.sources.push(`JustTCG Cardmarket Trend €${justRes.cmTrend}`);
      }
    } else if (justRes.reason) {
      logItem.sources.push(`JustTCG: ${justRes.reason}`);
    }
  }

  return { success: true, card: updated, log: logItem, usage: justUsage || getJustTcgUsageStats() };
}

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg'
};

const server = http.createServer(async (req, res) => {
  // CORS Headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // ==========================================
  // HEALTH CHECK ENDPOINT (RENDER + TURSO PING)
  // ==========================================
  const reqPath = (req.url || '/').split('?')[0];
  if (reqPath === '/health' && req.method === 'GET') {
    try {
      await dbClient.pingDb();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        status: 'ok',
        db: 'ok',
        uptime: Math.floor(process.uptime())
      }));
    } catch (err) {
      res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        status: 'error',
        db: 'unreachable',
        uptime: Math.floor(process.uptime())
      }));
    }
    return;
  }

  // ==========================================
  // AUTHENTICATION API ROUTES (2FA)
  // ==========================================
  if (req.url === '/api/auth/status' && req.method === 'GET') {
    const token = getBearerToken(req);
    const isValid = verifySessionToken(token);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      isSetup: authConfig.enabled,
      isAuthenticated: isValid
    }));
    return;
  }

  // Init 2FA Setup: Generate secret and OTPAuth URL (Protected against overwrite)
  if (req.url === '/api/auth/setup-init' && req.method === 'POST') {
    if (authConfig.enabled) {
      const token = getBearerToken(req);
      if (!verifySessionToken(token)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: false,
          error: "La protezione 2FA è già attiva su questo Vault. Solo l'amministratore autenticato può riconfigurarla."
        }));
        return;
      }
    }

    const secret = generateSecret(20);
    const otpAuthUrl = `otpauth://totp/CardVault:Fgavagnin?secret=${secret}&issuer=CardVault`;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      success: true,
      secret: secret,
      otpAuthUrl: otpAuthUrl,
      formattedSecret: secret.match(/.{1,4}/g).join(' ')
    }));
    return;
  }

  // Complete 2FA Setup: Validate first OTP & save password (Protected against overwrite)
  if (req.url === '/api/auth/setup-complete' && req.method === 'POST') {
    if (authConfig.enabled) {
      const token = getBearerToken(req);
      if (!verifySessionToken(token)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: false,
          error: "Operazione non consentita: la 2FA è già stata configurata. Impossibile sovrascrivere l'account senza autenticazione."
        }));
        return;
      }
    }

    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const { password, secret, otpCode } = JSON.parse(body);
        if (!password || password.length < 4) {
          throw new Error("La password deve contenere almeno 4 caratteri");
        }
        if (!secret || !verifyTOTP(secret, otpCode)) {
          throw new Error("Codice OTP non valido o scaduto. Inserisci il codice a 6 cifre visualizzato sulla tua app");
        }

        const salt = crypto.randomBytes(16).toString('hex');
        const passwordHash = hashPassword(password, salt);

        authConfig.enabled = true;
        authConfig.passwordHash = passwordHash;
        authConfig.salt = salt;
        authConfig.totpSecret = secret;
        authConfig.sessionSecret = crypto.randomBytes(32).toString('hex');

        await saveAuthConfig();

        const token = createSessionToken('admin', 30);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, token: token, message: "2FA attivata con successo!" }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // Login: Check Master Password + 6-digit TOTP Code
  if (req.url === '/api/auth/login' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const { password, otpCode, rememberMe } = JSON.parse(body);
        if (!authConfig.enabled) {
          // If not configured, allow access and create token
          const token = createSessionToken('admin', 30);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, token: token }));
          return;
        }

        const calculatedHash = hashPassword(password || '', authConfig.salt);
        if (calculatedHash !== authConfig.passwordHash) {
          throw new Error("Password non corretta");
        }

        if (!verifyTOTP(authConfig.totpSecret, otpCode)) {
          throw new Error("Codice OTP a 6 cifre non valido o scaduto");
        }

        const days = rememberMe ? 30 : 1;
        const token = createSessionToken('admin', days);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, token: token }));
      } catch (err) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // ==========================================
  // AUTH MIDDLEWARE FOR SENSITIVE API ENDPOINTS
  // ==========================================
  const isProtectedApi = (req.url.startsWith('/api/save') ||
                          req.url.startsWith('/api/cardtrader') ||
                          req.url === '/api/reset-all' ||
                          (req.url.startsWith('/api/portfolio') && req.method === 'POST'));

  if (isProtectedApi && authConfig.enabled) {
    const token = getBearerToken(req);
    if (!verifySessionToken(token)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: "Accesso non autorizzato. Effettua il login 2FA." }));
      return;
    }
  }

  // API: Status Check
  if (req.url === '/api/status' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status: 'ok',
      storage: 'turso',
      cardTraderConnected: !!CARDTRADER_TOKEN,
      twoFactorEnabled: authConfig.enabled,
      timestamp: new Date().toISOString()
    }));
    return;
  }

  // API: CardTrader Token Status & Validation
  if (req.url === '/api/cardtrader/status' && req.method === 'GET') {
    try {
      const info = await fetchCardTrader('/api/v2/info');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        connected: true,
        user: info.name || "Utente CardTrader",
        userId: info.user_id,
        appId: info.id
      }));
    } catch (err) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        connected: false,
        error: err.message
      }));
    }
    return;
  }

  // API: Save new CardTrader token
  if (req.url === '/api/cardtrader/set-token' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body);
        const newToken = (payload.token || '').trim();
        if (!newToken) throw new Error("Token vuoto");

        CARDTRADER_TOKEN = newToken;
        await dbClient.setKv('cardtrader_token', newToken);
        gamesCache = null;
        expansionsCache = null;
        blueprintsCache.clear();
        resolvedExpansionCache.clear();

        const info = await fetchCardTrader('/api/v2/info');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, user: info.name }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

    // API: 1-Click Auto-Fill da CardTrader Blueprint URL o Cardmarket URL
  if (req.url === '/api/cardtrader/lookup-blueprint' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body);
        const urlStr = (payload.url || '').trim();
        
        // --- INIZIO: INTERPRETAZIONE URL CARDMARKET ---
        if (urlStr.includes('cardmarket.com')) {
          const cmMatch = urlStr.match(/cardmarket\.com\/[a-z]{2}\/([^\/]+)\/Products\/Singles\/([^\/]+)\/([^?]+)/i);
          if (!cmMatch) throw new Error("URL Cardmarket non supportato o formato non valido.");
          const cmGame = cmMatch[1].toLowerCase();
          const cmExp = cmMatch[2].replace(/-/g, ' ');
          const cmName = cmMatch[3].replace(/-/g, ' ');
          
          let gameMapped = "yugioh";
          if (cmGame.includes('magic')) gameMapped = "mtg";
          if (cmGame.includes('pokemon')) gameMapped = "pokemon";

          let langCode = payload.language || "Italiano (ITA)";
          const langMatch = urlStr.match(/language=(\d+)/);
          if (langMatch) {
             const lMap = {'1': 'Inglese (EN)', '2': 'Francese (FR)', '3': 'Tedesco (DE)', '4': 'Spagnolo (ES)', '5': 'Italiano (ITA)', '6': 'Giapponese (JP)'};
             if (lMap[langMatch[1]]) langCode = lMap[langMatch[1]];
          }

          let ygoData = { code: "", imageUrl: "", ygoprodeckUrl: "" };
          if (gameMapped === "yugioh") {
              const ygoRes = await fetchYgoProDeck({ englishName: cmName, name: cmName, expansion: cmExp });
              if (ygoRes.success) {
                  ygoData.ygoprodeckUrl = ygoRes.ygoprodeckUrl || "";
                  ygoData.imageUrl = ygoRes.imageUrl || "";
                  ygoData.code = ygoRes.code || "";
              }
          }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            success: true,
            blueprintId: "",
            cardTraderUrl: "",
            name: cmName,
            englishName: cmName,
            expansion: cmExp,
            rarity: "",
            code: ygoData.code,
            game: gameMapped,
            ygoprodeckUrl: ygoData.ygoprodeckUrl,
            imageUrl: ygoData.imageUrl,
            imageUrlLarge: ygoData.imageUrl,
            imageUrlCropped: ygoData.imageUrl,
            language: langCode
          }));
        }
        // --- FINE: INTERPRETAZIONE URL CARDMARKET ---

        let blueprintId = null;
        const match = urlStr.match(/(?:cards\/|^)(\d+)/);
        if (match) blueprintId = parseInt(match[1], 10);
        
        if (!blueprintId) throw new Error("ID Blueprint non valido o non trovato nell'URL.");
        
        const bpData = await fetchCardTrader('/api/v2/blueprints/' + blueprintId);
        if (!bpData || !bpData.id) throw new Error("Blueprint non trovato su CardTrader");
        
        const engName = bpData.name;
        const rarity = bpData.version;
        const expId = bpData.expansion_id;
        
        let expansionName = "Sconosciuta";
        let game = "yugioh";
        if (bpData.game_id === 4) game = "yugioh";
        else if (bpData.game_id === 5) game = "pokemon";
        else if (bpData.game_id === 22) game = "riftbound";
        else if (bpData.game_id === 1) game = "mtg";

        const expansions = await getAllExpansions();
        const exp = expansions.find(e => e.id === expId);
        if (exp) expansionName = exp.name;

        let ygoData = { ygoprodeckUrl: "", imageUrl: "", imageUrlLarge: "", imageUrlCropped: "", code: "" };
        if (game === "yugioh") {
            const ygoRes = await fetchYgoProDeck({ englishName: engName, name: engName, expansion: expansionName });
            if (ygoRes.success) {
                ygoData.ygoprodeckUrl = ygoRes.ygoprodeckUrl || "";
                ygoData.imageUrl = ygoRes.imageUrl || "";
                ygoData.imageUrlLarge = ygoRes.imageUrlLarge || "";
                ygoData.imageUrlCropped = ygoRes.imageUrlCropped || "";
                ygoData.code = ygoRes.code || "";
            }
        }

        let ctRarity = rarity;
        let ctCode = ygoData.code;

        try {
            const mkt = await fetchCardTrader('/api/v2/marketplace/products?blueprint_id=' + blueprintId);
            const prods = Array.isArray(mkt) ? mkt : (mkt[blueprintId] || Object.values(mkt).flat());
            if (prods && prods.length > 0) {
                const ph = prods[0].properties_hash || {};
                if (!ctRarity || game !== "yugioh") {
                    ctRarity = ph.mtg_rarity || ph.pokemon_rarity || ph.rarity || ctRarity;
                }
                if (!ctCode || game !== "yugioh") {
                    ctCode = ph.collector_number || ph.number || ph.code || ctCode;
                }
            }
        } catch(e) {}

        let ctImageUrl = "";
        if (bpData.image && bpData.image.url) {
          if (bpData.image.url.startsWith('/')) ctImageUrl = 'https://www.cardtrader.com' + bpData.image.url;
          else ctImageUrl = bpData.image.url;
        }

        if (!ygoData.imageUrl && ctImageUrl) {
            ygoData.imageUrl = ctImageUrl;
            ygoData.imageUrlLarge = ctImageUrl;
            ygoData.imageUrlCropped = ctImageUrl;
        }
        
        const baseUrl = 'https://www.cardtrader.com/it/cards/';
        const finalCtUrl = bpData.slug ? (baseUrl + bpData.slug) : (baseUrl + blueprintId);
        
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          blueprintId: blueprintId,
          cardTraderUrl: finalCtUrl,
          name: engName,
          englishName: engName,
          expansion: expansionName,
          rarity: ctRarity,
          code: ctCode,
          game: game,
          ygoprodeckUrl: ygoData.ygoprodeckUrl,
          imageUrl: ygoData.imageUrl,
          imageUrlLarge: ygoData.imageUrlLarge,
          imageUrlCropped: ygoData.imageUrlCropped
        }));
      } catch (err) {
        console.error('[CardTrader Lookup] Errore:', err);
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // API: Sync a Single Card with CardTrader
  if (req.url === '/api/cardtrader/sync-single' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body);
        const card = payload.card;
        if (!card) throw new Error("Dati carta mancanti");

        const result = await fetchCardTraderPrice(card);
        if (result.success && result.listingsCount > 0) {
          const currentData = getStoredPortfolio();
          const cardIdx = (currentData.cards || []).findIndex(c => c.id === card.id || c.code === card.code || c.num === card.num);
          if (cardIdx !== -1) {
            currentData.cards[cardIdx].ctMin = result.minPrice;
            currentData.cards[cardIdx].ctTrend = result.trendPrice;
            currentData.cards[cardIdx].baseCtMin = result.minPrice;
            currentData.cards[cardIdx].baseCtTrend = result.trendPrice;
            currentData.cards[cardIdx].updatedAt = new Date().toISOString();
            const saved = await saveAllStores(currentData.cards, currentData.wants, new Date().toLocaleString("it-IT"), { forceReplace: true });
            result.tursoSynced = saved.tursoSynced;
            if (!saved.tursoSynced) result.tursoError = saved.tursoError;
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // API: JustTCG Monthly Quota Usage & Warning Stats
  if (req.url === '/api/justtcg/usage' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(getJustTcgUsageStats()));
    return;
  }

  // API: Providers Configuration Status
  if (req.url === '/api/config/providers' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      cardTrader: {
        configured: !!CARDTRADER_TOKEN,
        tokenMasked: CARDTRADER_TOKEN ? (CARDTRADER_TOKEN.slice(0, 10) + '...' + CARDTRADER_TOKEN.slice(-6)) : null
      },
      justTcg: {
        configured: !!JUSTTCG_API_KEY,
        keyMasked: JUSTTCG_API_KEY ? (JUSTTCG_API_KEY.slice(0, 4) + '...' + JUSTTCG_API_KEY.slice(-4)) : null,
        usage: getJustTcgUsageStats()
      },
      ygoProDeck: {
        configured: true,
        status: "Attivo (100% Gratuito - 15 req/sec)",
        provides: "Artwork HD, Statistiche Mostri, Descrizioni, Prezzi Base TCGplayer & eBay"
      }
    }));
    return;
  }

  // API: Save Provider Configuration
  if (req.url === '/api/config/providers' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body);
        if (payload.justTcgKey !== undefined) {
          JUSTTCG_API_KEY = payload.justTcgKey.trim();
          await dbClient.setKv('justtcg_api_key', JUSTTCG_API_KEY);
        }
        if (payload.cardTraderToken !== undefined) {
          CARDTRADER_TOKEN = payload.cardTraderToken.trim();
          await dbClient.setKv('cardtrader_token', CARDTRADER_TOKEN);
          gamesCache = null;
          expansionsCache = null;
          blueprintsCache.clear();
          resolvedExpansionCache.clear();
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, message: "Impostazioni API salvate con successo!" }));
      } catch(err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // API: Single Card Multi-Marketplace Sync (YGOPRODeck + JustTCG)
  if (req.url === '/api/marketplaces/sync-single' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body);
        const card = payload.card;
        if (!card) throw new Error("Dati carta mancanti");

        const result = await fetchMultiMarketplaceCard(card, payload.justTcgKey);
        result.card.updatedAt = new Date().toISOString();

        // Auto-save updated card immediately to all stores on disk
        const currentData = getStoredPortfolio();
        const cardIdx = (currentData.cards || []).findIndex(c => c.id === card.id || c.code === card.code || c.num === card.num);
        if (cardIdx !== -1) {
          currentData.cards[cardIdx] = result.card;
          const saved = await saveAllStores(currentData.cards, currentData.wants, new Date().toLocaleString("it-IT"), { forceReplace: true });
          result.tursoSynced = saved.tursoSynced;
          if (!saved.tursoSynced) result.tursoError = saved.tursoError;
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  async function markScannerStoreLegacySynced(saved) {
    if (!saved || saved.tursoSynced === false || saved.rejectedStale) return;
    try {
      const scannerStore = await getScannerStore({
        ROOT_DIR,
        getStoredPortfolio,
        saveAllStores
      });
      if (scannerStore && typeof scannerStore.markLegacySynced === 'function') {
        await scannerStore.markLegacySynced(0, saved.lastUpdated, saved.lastUpdatedIso);
      }
    } catch (syncMarkErr) {
      console.warn('[4-Level Sync] Errore aggiornamento legacyLastUpdatedIso:', syncMarkErr.message);
    }
  }

  // API: Batch Multi-Marketplace Sync for All Cards
  if (req.url === '/api/marketplaces/sync-all' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body);
        const inputCards = payload.cards || [];
        if (inputCards.length === 0) throw new Error("Lista carte vuota");

        console.log(`[Multi-Marketplace Sync] Inizio sincronizzazione per ${inputCards.length} carte...`);

        const updatedCards = [];
        const logs = [];

        for (let i = 0; i < inputCards.length; i++) {
          const card = inputCards[i];
          try {
            const resItem = await fetchMultiMarketplaceCard(card, payload.justTcgKey);
            resItem.card.updatedAt = new Date().toISOString();
            updatedCards.push(resItem.card);
            logs.push(resItem.log);
          } catch(itemErr) {
            updatedCards.push(card);
            logs.push({
              cardName: card.name,
              code: card.code,
              error: itemErr.message
            });
          }
          await new Promise(r => setTimeout(r, 100));
        }

        // Save updated cards to Turso cloud database immediately
        const wants = payload.wants || [];
        const lastUpdated = new Date().toLocaleString("it-IT");
        const saved = await saveAllStores(updatedCards, wants, lastUpdated, {
          mode: 'merge',
          clientLastUpdatedIso: payload.lastUpdatedIso,
          clientVersion: payload.version
        });
        await markScannerStoreLegacySynced(saved);

        console.log(`[Multi-Marketplace Sync] Completato! ${updatedCards.length} carte arricchite con immagini e mercati.`);

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          tursoSynced: saved.tursoSynced,
          ...(saved.tursoError ? { tursoError: saved.tursoError } : {}),
          version: saved.version,
          lastUpdatedIso: saved.lastUpdatedIso,
          cards: saved.cards || updatedCards,
          logs: logs,
          usage: getJustTcgUsageStats(),
          message: saved.tursoSynced
            ? `${updatedCards.length} carte sincronizzate con successo con YGOPRODeck, Immagini HD e Mercati Globali!`
            : `Sincronizzazione completata ma salvataggio Turso fallito: ${saved.tursoError}`
        }));
      } catch (err) {
        console.error('[Multi-Marketplace Sync] Errore:', err);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // API: Full Batch Sync All Cards with CardTrader and Save directly to CSV
  if (req.url === '/api/cardtrader/sync-all' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body);
        const inputCards = payload.cards || [];
        if (inputCards.length === 0) throw new Error("Lista carte vuota");

        console.log(`[CardTrader Live Sync] Inizio sincronizzazione per ${inputCards.length} carte...`);

        const updatedCards = [];
        const logs = [];

        for (let i = 0; i < inputCards.length; i++) {
          const card = { ...inputCards[i] };
          try {
            const resPrice = await fetchCardTraderPrice(card);
            if (resPrice.success && resPrice.listingsCount > 0) {
              const oldMin = card.ctMin;
              const oldTrend = card.ctTrend;

              card.ctMin = resPrice.minPrice;
              card.ctTrend = resPrice.trendPrice;
              card.baseCtMin = resPrice.minPrice;
              card.baseCtTrend = resPrice.trendPrice;
              card.updatedAt = new Date().toISOString();

              logs.push({
                cardName: card.name,
                code: card.code,
                oldCtMin: oldMin,
                newCtMin: resPrice.minPrice,
                oldCtTrend: oldTrend,
                newCtTrend: resPrice.trendPrice,
                listings: resPrice.listingsCount,
                matchedListings: resPrice.matchedListingsCount,
                filterLevel: resPrice.filterLevel || 'Filtro Automatico',
                expansion: resPrice.expansionName
              });
            } else {
              logs.push({
                cardName: card.name,
                code: card.code,
                status: 'no_listings',
                note: resPrice.reason || resPrice.note || 'Nessuna inserzione attiva'
              });
            }
          } catch (itemErr) {
            logs.push({
              cardName: card.name,
              code: card.code,
              status: 'error',
              error: itemErr.message
            });
          }

          card.updatedAt = card.updatedAt || new Date().toISOString();
          updatedCards.push(card);
          await new Promise(r => setTimeout(r, 100));
        }

        // Save updated cards to Turso cloud database immediately
        const wants = payload.wants || [];
        const lastUpdated = new Date().toLocaleString("it-IT");
        const saved = await saveAllStores(updatedCards, wants, lastUpdated, {
          mode: 'merge',
          clientLastUpdatedIso: payload.lastUpdatedIso,
          clientVersion: payload.version
        });
        await markScannerStoreLegacySynced(saved);

        console.log(`[CardTrader Live Sync] Completato con successo! File CSV e database aggiornati.`);

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          tursoSynced: saved.tursoSynced,
          ...(saved.tursoError ? { tursoError: saved.tursoError } : {}),
          version: saved.version,
          lastUpdatedIso: saved.lastUpdatedIso,
          cards: saved.cards || updatedCards,
          logs: logs,
          message: saved.tursoSynced
            ? `${updatedCards.length} carte sincronizzate con CardTrader API e salvate su Turso!`
            : `Prezzi aggiornati ma salvataggio Turso fallito: ${saved.tursoError}`
        }));
      } catch (err) {
        console.error('[CardTrader Live Sync] Errore:', err);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // API: Get Full Portfolio & Wants (JSON) — proiezione derivata 1:1 da four_level_store
  if (req.url === '/api/portfolio' && req.method === 'GET') {
    try {
      const data = getStoredPortfolio();
      let projectedCards = data.cards || [];
      try {
        const scannerStore = await getScannerStore({
          ROOT_DIR,
          getStoredPortfolio,
          saveAllStores
        });
        if (scannerStore && scannerStore.loaded && typeof scannerStore.toLegacyCards === 'function') {
          projectedCards = scannerStore.toLegacyCards();
        }
      } catch (_) {}
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        success: true,
        cards: projectedCards,
        wants: data.wants || [],
        version: data.version || 0,
        lastUpdated: data.lastUpdated || new Date().toLocaleString("it-IT"),
        lastUpdatedIso: data.lastUpdatedIso || new Date().toISOString()
      }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
    return;
  }

  // API: Save Portfolio Cards & Wants (Turso Cloud DB)
  if ((req.url === '/api/save-portfolio' || req.url === '/api/portfolio') && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body);
        const cards = payload.cards || [];
        const wants = payload.wants || [];
        const lastUpdated = payload.lastUpdated || new Date().toLocaleString("it-IT");

        const saved = await saveAllStores(cards, wants, lastUpdated, {
          mode: payload.mode === 'replace' ? 'replace' : 'merge',
          forceReplace: payload.forceReplace === true,
          allowShrink: payload.allowShrink === true,
          clientLastUpdatedIso: payload.lastUpdatedIso,
          clientVersion: payload.version
        });
        await markScannerStoreLegacySynced(saved);

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          tursoSynced: saved.tursoSynced,
          ...(saved.tursoError ? { tursoError: saved.tursoError } : {}),
          rejectedStale: Boolean(saved.rejectedStale),
          count: (saved.cards || cards).length,
          wantsCount: (saved.wants || wants).length,
          version: saved.version,
          lastUpdated: saved.lastUpdated || lastUpdated,
          lastUpdatedIso: saved.lastUpdatedIso,
          message: saved.tursoSynced
            ? 'Portfolio e Wants sincronizzati con successo su Turso!'
            : `Attenzione: salvataggio su Turso fallito (${saved.tursoError})`
        }));
      } catch (err) {
        console.error('[CardVault Sync] Errore salvataggio:', err);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, tursoSynced: false, error: err.message }));
      }
    });
    return;
  }

  // API: Export portfolio as CSV dynamically from Turso-backed cache
  if (req.url === '/api/load-portfolio' && req.method === 'GET') {
    try {
      const data = getStoredPortfolio();
      const content = convertCardsToCsv(data.cards || []);
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(content);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // API: Atomic Full Reset (Inventory, Wants, Set & Binder, Meta & Gap)
  if (reqPath === '/api/reset-all' && req.method === 'POST') {
    try {
      const resetAt = Date.now();
      const nowIso = new Date(resetAt).toISOString();
      const nowIt = new Date(resetAt).toLocaleString("it-IT");
      const nextVersion = Math.max((Number(portfolioCache?.version) || 0) + 1, resetAt);

      const emptyPortfolio = {
        cards: [],
        wants: [],
        version: nextVersion,
        lastUpdated: nowIt,
        lastUpdatedIso: nowIso
      };

      // 1. Persist empty state to Turso / SQLite first (fail with 500 if Turso write fails)
      await dbClient.savePortfolio(emptyPortfolio, { replace: true });
      await dbClient.clearFourLevelStore();
      await dbClient.setKv('portfolio_explicitly_empty', { empty: true, resetAt });

      // Remove cached Meta & Gap / Binder / Set entries in app_kv while preserving auth & API keys
      try {
        const client = dbClient.getClient();
        await client.execute(
          "DELETE FROM app_kv WHERE key LIKE 'meta_%' OR key LIKE 'ranking_%' OR key LIKE 'binder_%' OR key LIKE 'set_%'"
        );
      } catch (kvErr) {
        console.warn('[Reset All] Pulizia chiavi cache app_kv parziale:', kvErr.message);
      }

      // 2. Clear in-memory portfolio cache
      portfolioCache = emptyPortfolio;
      tursoBootHydrated = true;

      // 3. Clear in-memory 4-level Set & Binder store
      try {
        const scannerStore = await getScannerStore({
          ROOT_DIR,
          getStoredPortfolio,
          saveAllStores
        });
        if (scannerStore && scannerStore.data) {
          scannerStore.data.version = 1;
          scannerStore.data.legacySyncedAtMs = resetAt;
          scannerStore.data.legacyLastUpdated = nowIt;
          scannerStore.data.legacyLastUpdatedIso = nowIso;
          scannerStore.data.concepts = {};
          scannerStore.data.sets = {};
          scannerStore.data.expansionSlots = {};
          scannerStore.data.variants = {};
          scannerStore.data.inventory = {};
          scannerStore.data.expansionProgress = {};
          if (typeof scannerStore._createEmptyDirty === 'function') {
            scannerStore._dirty = scannerStore._createEmptyDirty();
          }
          scannerStore.loaded = true;
        }
      } catch (storeErr) {
        console.warn('[Reset All] Errore pulizia store 4-livelli in memoria:', storeErr.message);
      }

      // 4. Clear in-memory Meta & Gap caches
      try {
        if (typeof metaDeckRepository.invalidateRankingCache === 'function') {
          metaDeckRepository.invalidateRankingCache();
        }
        const repo = metaDeckRepository.defaultRepository;
        if (repo) {
          if (repo.rankingCache && typeof repo.rankingCache.clear === 'function') repo.rankingCache.clear();
          if (repo.archetypeCatalogCache && typeof repo.archetypeCatalogCache.clear === 'function') repo.archetypeCatalogCache.clear();
          if (repo.cardMetadataByPasscode && typeof repo.cardMetadataByPasscode.clear === 'function') repo.cardMetadataByPasscode.clear();
          if (repo.cardMetadataByName && typeof repo.cardMetadataByName.clear === 'function') repo.cardMetadataByName.clear();
          if (repo.cache && typeof repo.cache.clear === 'function') {
            repo.cache.clear();
          } else if (repo.cache && typeof repo.cache === 'object') {
            repo.cache = {};
          }
        }
      } catch (metaErr) {
        console.warn('[Reset All] Errore pulizia cache Meta & Gap in memoria:', metaErr.message);
      }

      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, resetAt }));
    } catch (err) {
      console.error('[Reset All] Errore critico durante reset completo su Turso:', err);
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        ok: false,
        success: false,
        error: err.message || 'Errore durante il reset completo su Turso'
      }));
    }
    return;
  }

  // API: Mobile & AI Scanner Routes (/api/scanner/*, /api/arch/*, /api/catalog/*)
  if (
    req.url &&
    (req.url.startsWith('/api/scanner') ||
      req.url.startsWith('/api/arch') ||
      req.url.startsWith('/api/catalog'))
  ) {
    const handled = await handleScannerRequest(req, res, {
      ROOT_DIR,
      PORT,
      authConfig,
      getBearerToken,
      verifySessionToken,
      getCardTraderToken: () => CARDTRADER_TOKEN,
      getJustTcgKey: () => getJustTcgApiKey(),
      loadJustTcgUsage,
      recordJustTcgCall,
      fetchYgoProDeck,
      fetchCardTraderPrice,
      canonicalizeYgoRarity,
      fetchJustTcgPrice,
      getAllExpansions,
      getExpansionBlueprints,
      getCardTraderGameId,
      listCardTraderPrintVariants,
      getStoredPortfolio,
      saveAllStores
    });
    if (handled || res.headersSent) return;
  }

  // API: Riftbound Deck & Meta Routes (/api/riftbound/*)
  if (req.url && req.url.startsWith('/api/riftbound/')) {
    const handled = await handleRiftboundRequest(req, res, {
      ROOT_DIR,
      PORT,
      getScannerStore,
      getStoredPortfolio,
      saveAllStores
    });
    if (handled || res.headersSent) return;
  }

  // API: MTG Commander Meta & Deck Routes (/api/mtg/*)
  if (req.url && req.url.startsWith('/api/mtg/')) {
    const handled = await handleMtgRequest(req, res, {
      ROOT_DIR,
      PORT,
      getScannerStore,
      getStoredPortfolio,
      saveAllStores
    });
    if (handled || res.headersSent) return;
  }

  // Static File Serving
  let filePath = path.join(ROOT_DIR, req.url === '/' ? 'index.html' : req.url.split('?')[0]);
  const ext = path.extname(filePath).toLowerCase();

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }

    const contentType = mimeTypes[ext] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate' });
    fs.createReadStream(filePath).pipe(res);
  });
});

async function bootstrap() {
  await dbClient.initDb();
  await loadAuthConfig();
  await hydrateJustTcgUsageFromDb();
  await hydrateProviderTokensFromDb();
  await loadStateFromTurso();
  try {
    const scannerStore = await getScannerStore({
      ROOT_DIR,
      getStoredPortfolio,
      saveAllStores
    });
    if (scannerStore && scannerStore.loaded && typeof scannerStore.toLegacyCards === 'function') {
      const projectedCards = scannerStore.toLegacyCards();
      const legacyCount = Array.isArray(portfolioCache.cards) ? portfolioCache.cards.length : 0;
      if (projectedCards.length !== legacyCount) {
        console.log(`[Boot Sync] Riallineamento legacy cards (${legacyCount} -> ${projectedCards.length}) da four_level_store...`);
        await saveAllStores(projectedCards, portfolioCache.wants || [], new Date().toLocaleString('it-IT'), {
          forceReplace: true,
          allowShrink: true
        });
      }
    }
  } catch (bootSyncErr) {
    console.warn('[Boot Sync] Errore riallineamento iniziale da four_level_store:', bootSyncErr.message);
  }
  await hydrateGeminiKeyFromDb();
  await metaDeckRepository.hydrateFromDb('yugioh');

  server.listen(PORT, '0.0.0.0', () => {
    const dbUrl = dbClient.getDatabaseUrl();
    const dbLabel = dbUrl.startsWith('file:') ? 'SQLite locale (file:)' : 'Turso Cloud (libSQL)';
    console.log('====================================================');
    console.log(`🚀 CardVault TCG Server attivo su: http://0.0.0.0:${PORT}`);
    getLanIpAddresses().forEach(ip => console.log(`📱 App Mobile Android (Wi-Fi): http://${ip.address}:${PORT}`));
    console.log(`🗄️  Database: ${dbLabel} (${portfolioCache.cards.length} carte caricate)`);
    console.log(`⚡ CardTrader API: ${CARDTRADER_TOKEN ? 'Connessa (Token Attivo)' : 'Non configurata (imposta CARDTRADER_TOKEN)'}`);
    console.log(`🔐 Sicurezza 2FA: ${authConfig.enabled ? 'Attiva' : 'In attesa di configurazione iniziale'}`);
    console.log('====================================================');
  });
}

bootstrap().catch((err) => {
  console.error('[Bootstrap] Errore fatale avvio server:', err);
  process.exit(1);
});








