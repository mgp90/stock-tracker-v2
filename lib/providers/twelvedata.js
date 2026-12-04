/**
 * Twelve Data adapter (https://twelvedata.com).
 * Free "Basic" plan: US equities, forex and crypto; 8 credits/minute, 800/day; 1 credit per symbol.
 * The API key is sent in the Authorization header so it never appears in URLs or logs.
 */
import { fetchJson, toNumber } from './http.js';

const BASE_URL = 'https://api.twelvedata.com';

const RANGE_PARAMS = {
  '1D': { interval: '15min', outputsize: 48 },
  '1W': { interval: '1h', outputsize: 40 },
  '1M': { interval: '1day', outputsize: 30 },
  '3M': { interval: '1day', outputsize: 65 },
  '1Y': { interval: '1week', outputsize: 52 },
  ALL: { interval: '1month', outputsize: 60 }
};

function authHeaders(apiKey) {
  return { Authorization: `apikey ${apiKey}` };
}

function isError(payload) {
  return !payload || payload.status === 'error' || (payload.code && payload.message);
}

function apiError(payload) {
  const err = new Error(`Twelve Data: ${payload?.message || 'request failed'}`);
  err.status = payload?.code;
  return err;
}

/**
 * A single-symbol request returns the object itself; a batch returns an object keyed by symbol.
 */
function unbatch(payload, keys) {
  if (keys.length === 1) return { [keys[0]]: payload };
  return payload || {};
}

/** Returns Map<tdSymbol, rawQuote>. Symbols the provider rejects are left out. */
export async function fetchQuotes(tdSymbols, { apiKey, fetchImpl }) {
  const url = `${BASE_URL}/quote?symbol=${encodeURIComponent(tdSymbols.join(','))}`;
  const payload = await fetchJson(fetchImpl, url, { headers: authHeaders(apiKey) });
  if (tdSymbols.length > 1 && isError(payload)) throw apiError(payload);

  const out = new Map();
  const bySymbol = unbatch(payload, tdSymbols);
  for (const sym of tdSymbols) {
    const q = bySymbol[sym];
    if (isError(q)) continue;
    const price = toNumber(q.close);
    if (price === null) continue;
    out.set(sym, {
      name: q.name,
      currency: q.currency,
      price,
      previousClose: toNumber(q.previous_close) ?? price,
      dayHigh: toNumber(q.high) ?? price,
      dayLow: toNumber(q.low) ?? price,
      volume: toNumber(q.volume) ?? 0,
      timestamp: (toNumber(q.last_quote_at) ?? toNumber(q.timestamp) ?? Date.now() / 1000) * 1000
    });
  }
  return out;
}

function parseUtcDatetime(datetime) {
  const iso = datetime.includes(' ') ? `${datetime.replace(' ', 'T')}Z` : `${datetime}T00:00:00Z`;
  return Date.parse(iso);
}

/** Returns { name, currency, points } or throws. */
export async function fetchHistory(tdSymbol, range, { apiKey, fetchImpl }) {
  const params = RANGE_PARAMS[range] || RANGE_PARAMS['1M'];
  const url =
    `${BASE_URL}/time_series?symbol=${encodeURIComponent(tdSymbol)}` +
    `&interval=${params.interval}&outputsize=${params.outputsize}&timezone=UTC`;
  const payload = await fetchJson(fetchImpl, url, { headers: authHeaders(apiKey) });
  if (isError(payload)) throw apiError(payload);

  const points = [];
  for (const v of payload.values || []) {
    const close = toNumber(v.close);
    const timestamp = parseUtcDatetime(String(v.datetime || ''));
    if (close === null || !Number.isFinite(timestamp)) continue;
    const open = toNumber(v.open) ?? close;
    points.push({
      timestamp,
      open,
      high: toNumber(v.high) ?? Math.max(open, close),
      low: toNumber(v.low) ?? Math.min(open, close),
      close,
      volume: toNumber(v.volume) ?? 0
    });
  }
  points.sort((a, b) => a.timestamp - b.timestamp); // API returns newest first
  return { name: null, currency: payload.meta?.currency, points };
}

/** Returns Map<currency, unitsPerUsd> for the requested currencies (USD excluded). */
export async function fetchFxRates(currencies, { apiKey, fetchImpl }) {
  const pairs = currencies.map((c) => `USD/${c}`);
  const url = `${BASE_URL}/exchange_rate?symbol=${encodeURIComponent(pairs.join(','))}`;
  const payload = await fetchJson(fetchImpl, url, { headers: authHeaders(apiKey) });
  if (pairs.length > 1 && isError(payload)) throw apiError(payload);

  const out = new Map();
  const byPair = unbatch(payload, pairs);
  currencies.forEach((currency, idx) => {
    const entry = byPair[pairs[idx]];
    if (isError(entry)) return;
    const rate = toNumber(entry.rate);
    if (rate && rate > 0) out.set(currency, rate);
  });
  return out;
}
