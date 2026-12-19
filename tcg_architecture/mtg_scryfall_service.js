/**
 * Scryfall Batch & Metadata Service for MTG (Pure JS, zero npm dependencies).
 *
 * Exports:
 * - fetchScryfallCollection(cards)
 * - fetchScryfallJson(url)
 * - extractScryfallPriceByFinish(card, finish)
 * - extractScryfallImages(card)
 * - extractScryfallMechanics(card)
 */

const https = require('https');

const SCRYFALL_HEADERS = {
  'User-Agent': 'CardVaultTCG/1.0',
  Accept: 'application/json'
};
const SCRYFALL_TIMEOUT_MS = 10000;
const SCRYFALL_CHUNK_SIZE = 75;
const SCRYFALL_DELAY_MS = 100;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function ensureHttpsUrl(url) {
  const s = String(url || '').trim();
  if (!s) return '';
  return s.replace(/^http:\/\//i, 'https://');
}

function fetchScryfallJson(url) {
  return new Promise((resolve) => {
    try {
      const req = https.get(url, { headers: SCRYFALL_HEADERS }, (res) => {
        let body = '';
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          if (res.statusCode && res.statusCode >= 400) {
            return resolve(null);
          }
          try {
            resolve(JSON.parse(body));
          } catch (_) {
            resolve(null);
          }
        });
      });
      req.setTimeout(SCRYFALL_TIMEOUT_MS, () => {
        req.destroy();
        resolve(null);
      });
      req.on('error', () => resolve(null));
    } catch (_) {
      resolve(null);
    }
  });
}

function postScryfallCollectionChunk(identifiers) {
  return new Promise((resolve) => {
    try {
      const payload = JSON.stringify({ identifiers });
      const req = https.request(
        'https://api.scryfall.com/cards/collection',
        {
          method: 'POST',
          headers: {
            ...SCRYFALL_HEADERS,
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload)
          }
        },
        (res) => {
          let body = '';
          res.on('data', (chunk) => {
            body += chunk;
          });
          res.on('end', () => {
            if (res.statusCode && res.statusCode >= 400) {
              return resolve({ data: [], not_found: identifiers });
            }
            try {
              const parsed = JSON.parse(body);
              resolve({
                data: Array.isArray(parsed?.data) ? parsed.data : [],
                not_found: Array.isArray(parsed?.not_found) ? parsed.not_found : []
              });
            } catch (_) {
              resolve({ data: [], not_found: identifiers });
            }
          });
        }
      );
      req.setTimeout(SCRYFALL_TIMEOUT_MS, () => {
        req.destroy();
        resolve({ data: [], not_found: identifiers });
      });
      req.on('error', () => resolve({ data: [], not_found: identifiers }));
      req.write(payload);
      req.end();
    } catch (_) {
      resolve({ data: [], not_found: identifiers });
    }
  });
}

function toScryfallIdentifier(card) {
  if (!card || typeof card !== 'object') return null;
  const scryfallId = String(card.scryfallId || card.id || '').trim();
  if (scryfallId) {
    return { id: scryfallId };
  }
  const set = String(card.set || card.setCode || '').trim().toLowerCase();
  const collectorNumber = String(card.collector_number || card.collectorNumber || '').trim();
  if (set && collectorNumber && set !== 'misc') {
    return { set, collector_number: collectorNumber };
  }
  const name = String(card.name || card.englishName || '').trim();
  if (name) {
    return { name };
  }
  return null;
}

/**
 * Fetches Scryfall card objects in batches of up to 75 identifiers via POST /cards/collection.
 * @param {Array<object>} cards
 * @returns {Promise<{ data: Array<object>, notFound: Array<object> }>}
 */
async function fetchScryfallCollection(cards) {
  if (!Array.isArray(cards) || cards.length === 0) {
    return { data: [], notFound: [] };
  }

  const identifiers = [];
  for (const card of cards) {
    const ident = toScryfallIdentifier(card);
    if (ident) identifiers.push(ident);
  }

  if (identifiers.length === 0) {
    return { data: [], notFound: [] };
  }

  const data = [];
  const notFound = [];

  for (let i = 0; i < identifiers.length; i += SCRYFALL_CHUNK_SIZE) {
    if (i > 0) {
      await sleep(SCRYFALL_DELAY_MS);
    }
    const chunk = identifiers.slice(i, i + SCRYFALL_CHUNK_SIZE);
    const res = await postScryfallCollectionChunk(chunk);
    if (Array.isArray(res.data)) data.push(...res.data);
    if (Array.isArray(res.not_found)) notFound.push(...res.not_found);
  }

  return { data, notFound };
}

function normalizeTargetFinish(finish) {
  const f = String(finish || '').trim().toLowerCase();
  if (f.includes('etched')) return 'etched';
  if (
    f &&
    !f.includes('non-foil') &&
    !f.includes('nonfoil') &&
    !f.includes('normale') &&
    !f.includes('standard') &&
    f.includes('foil')
  ) {
    return 'foil';
  }
  return 'nonfoil';
}

/**
 * Extracts price from Scryfall card strictly honoring finish:
 * - etched -> eur_etched -> usd_etched*0.92 (isEstimate) -> eur_foil (finishFallback: 'foil') -> never non-foil eur
 * - foil   -> eur_foil   -> usd_foil*0.92   (isEstimate) -> never non-foil eur
 * - nonfoil -> eur       -> usd*0.92        (isEstimate)
 */
function extractScryfallPriceByFinish(card, finish) {
  const prices = card?.prices || {};
  const targetFinish = normalizeTargetFinish(finish);

  const toNum = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const usdToEur = (v) => {
    const n = toNum(v);
    return n > 0 ? Number((n * 0.92).toFixed(2)) : 0;
  };

  if (targetFinish === 'etched') {
    const eurEtched = toNum(prices.eur_etched);
    if (eurEtched > 0) {
      const unitPrice = Number(eurEtched.toFixed(2));
      return { unitPrice, eurPrice: unitPrice, isEstimate: false, sourceFinish: 'etched', finishFallback: null };
    }
    const usdEtchedEst = usdToEur(prices.usd_etched);
    if (usdEtchedEst > 0) {
      return { unitPrice: usdEtchedEst, eurPrice: usdEtchedEst, isEstimate: true, sourceFinish: 'etched', finishFallback: null };
    }
    const eurFoil = toNum(prices.eur_foil);
    if (eurFoil > 0) {
      const unitPrice = Number(eurFoil.toFixed(2));
      return { unitPrice, eurPrice: unitPrice, isEstimate: false, sourceFinish: 'foil', finishFallback: 'foil' };
    }
    return { unitPrice: 0, eurPrice: 0, isEstimate: false, sourceFinish: null, finishFallback: null };
  }

  if (targetFinish === 'foil') {
    const eurFoil = toNum(prices.eur_foil);
    if (eurFoil > 0) {
      const unitPrice = Number(eurFoil.toFixed(2));
      return { unitPrice, eurPrice: unitPrice, isEstimate: false, sourceFinish: 'foil', finishFallback: null };
    }
    const usdFoilEst = usdToEur(prices.usd_foil);
    if (usdFoilEst > 0) {
      return { unitPrice: usdFoilEst, eurPrice: usdFoilEst, isEstimate: true, sourceFinish: 'foil', finishFallback: null };
    }
    return { unitPrice: 0, eurPrice: 0, isEstimate: false, sourceFinish: null, finishFallback: null };
  }

  const eur = toNum(prices.eur);
  if (eur > 0) {
    const unitPrice = Number(eur.toFixed(2));
    return { unitPrice, eurPrice: unitPrice, isEstimate: false, sourceFinish: 'nonfoil', finishFallback: null };
  }
  const usdEst = usdToEur(prices.usd);
  if (usdEst > 0) {
    return { unitPrice: usdEst, eurPrice: usdEst, isEstimate: true, sourceFinish: 'nonfoil', finishFallback: null };
  }
  return { unitPrice: 0, eurPrice: 0, isEstimate: false, sourceFinish: null, finishFallback: null };
}

function extractScryfallImages(card) {
  if (!card || typeof card !== 'object') {
    return { imageUrl: '', imageUrlLarge: '' };
  }
  const uris = card.image_uris || card.card_faces?.[0]?.image_uris || {};
  const imageUrl = ensureHttpsUrl(uris.small || uris.normal || uris.png || uris.large || '');
  const imageUrlLarge = ensureHttpsUrl(uris.large || uris.normal || uris.png || uris.small || '');
  return { imageUrl, imageUrlLarge };
}

function extractScryfallMechanics(card) {
  if (!card || typeof card !== 'object') return null;

  const faces = Array.isArray(card.card_faces) ? card.card_faces : [];
  const oracleText = faces.length > 0
    ? faces.map((f) => f.oracle_text).filter(Boolean).join('\n---\n') || (card.oracle_text || '')
    : (card.oracle_text || '');

  const manaCost = card.mana_cost || (
    faces.length > 0 ? faces.map((f) => f.mana_cost).filter(Boolean).join(' // ') : ''
  );

  const colors = Array.isArray(card.colors)
    ? card.colors
    : (faces.length > 0 ? Array.from(new Set(faces.flatMap((f) => f.colors || []))) : []);

  const allParts = Array.isArray(card.all_parts)
    ? card.all_parts.map((p) => ({
        id: p.id || null,
        component: p.component || '',
        name: p.name || '',
        typeLine: p.type_line || ''
      }))
    : [];

  return {
    oracleId: card.oracle_id || null,
    oracleText,
    typeLine: card.type_line || '',
    manaCost,
    cmc: card.cmc !== undefined && card.cmc !== null ? Number(card.cmc) : null,
    colors,
    colorIdentity: Array.isArray(card.color_identity) ? card.color_identity : [],
    keywords: Array.isArray(card.keywords) ? card.keywords : [],
    legalities: card.legalities && typeof card.legalities === 'object' ? card.legalities : {},
    power: card.power !== undefined ? card.power : (faces[0]?.power ?? null),
    toughness: card.toughness !== undefined ? card.toughness : (faces[0]?.toughness ?? null),
    layout: card.layout || null,
    allParts,
    edhrecRank: card.edhrec_rank !== undefined && card.edhrec_rank !== null ? Number(card.edhrec_rank) : null,
    frameEffects: Array.isArray(card.frame_effects) ? card.frame_effects : [],
    promoTypes: Array.isArray(card.promo_types) ? card.promo_types : []
  };
}

module.exports = {
  fetchScryfallJson,
  fetchScryfallCollection,
  extractScryfallPriceByFinish,
  extractScryfallImages,
  extractScryfallMechanics
};
