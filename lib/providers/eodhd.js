/**
 * EODHD adapter (https://eodhd.com).
 * Free plan: 20 API calls per day in total. Used for Japanese and European listings.
 * EODHD only accepts the key as the `api_token` query parameter.
 * Each ticker in a multi-ticker real-time request is counted as one call.
 */
import { fetchJson, toNumber } from './http.js';

const BASE_URL = 'https://eodhd.com/api';
const DAY_MS = 24 * 60 * 60 * 1000;

// Only daily-or-longer ranges: intraday data is not part of the free plan.
const RANGE_PARAMS = {
  '1M': { period: 'd', days: 45, keep: 30 },
  '3M': { period: 'd', days: 100, keep: 65 },
  '1Y': { period: 'w', days: 372, keep: 52 },
  ALL: { period: 'm', days: 5 * 366, keep: 60 }
};

export function supportsHistoryRange(range) {
  return Boolean(RANGE_PARAMS[range]);
}

/** Returns Map<eodhdCode, rawQuote>. Tickers without a usable price are left out. */
export async function fetchQuotes(codes, { apiKey, fetchImpl }) {
  const [first, ...rest] = codes;
  let url = `${BASE_URL}/real-time/${encodeURIComponent(first)}?fmt=json&api_token=${encodeURIComponent(apiKey)}`;
  if (rest.length) url += `&s=${encodeURIComponent(rest.join(','))}`;
  const payload = await fetchJson(fetchImpl, url);
  const rows = Array.isArray(payload) ? payload : [payload];

  const out = new Map();
  for (const row of rows) {
    if (!row || !row.code) continue;
    const price = toNumber(row.close);
    if (price === null) continue; // EODHD returns "NA" for unknown or unavailable tickers
    out.set(String(row.code).toUpperCase(), {
      name: null,
      currency: null, // not reported; the exchange's default currency is used
      price,
      previousClose: toNumber(row.previousClose) ?? price,
      dayHigh: toNumber(row.high) ?? price,
      dayLow: toNumber(row.low) ?? price,
      volume: toNumber(row.volume) ?? 0,
      timestamp: (toNumber(row.timestamp) ?? Date.now() / 1000) * 1000
    });
  }
  return out;
}

/** Returns { name, currency, points } or throws. */
export async function fetchHistory(code, range, { apiKey, fetchImpl, nowMs = Date.now() }) {
  const params = RANGE_PARAMS[range];
  if (!params) throw new Error(`EODHD: range ${range} not supported`);
  const from = new Date(nowMs - params.days * DAY_MS).toISOString().slice(0, 10);
  const url =
    `${BASE_URL}/eod/${encodeURIComponent(code)}?fmt=json&period=${params.period}` +
    `&from=${from}&api_token=${encodeURIComponent(apiKey)}`;
  const payload = await fetchJson(fetchImpl, url);
  if (!Array.isArray(payload)) throw new Error('EODHD: unexpected history response');

  const points = [];
  for (const row of payload) {
    const close = toNumber(row.close);
    const timestamp = Date.parse(`${row.date}T00:00:00Z`);
    if (close === null || !Number.isFinite(timestamp)) continue;
    const open = toNumber(row.open) ?? close;
    points.push({
      timestamp,
      open,
      high: toNumber(row.high) ?? Math.max(open, close),
      low: toNumber(row.low) ?? Math.min(open, close),
      close,
      volume: toNumber(row.volume) ?? 0
    });
  }
  return { name: null, currency: null, points: points.slice(-params.keep) };
}
