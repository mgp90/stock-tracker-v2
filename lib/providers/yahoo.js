/**
 * Yahoo Finance chart endpoint (unofficial, no key). Last live fallback before simulated data.
 */
import { fetchJson, toNumber } from './http.js';

const RANGE_PARAMS = {
  '1D': { range: '1d', interval: '15m' },
  '1W': { range: '5d', interval: '1h' },
  '1M': { range: '1mo', interval: '1d' },
  '3M': { range: '3mo', interval: '1d' },
  '1Y': { range: '1y', interval: '1wk' },
  ALL: { range: '5y', interval: '1mo' }
};

function toYahooSymbol(symbol) {
  if (symbol.includes('=')) return symbol;
  return symbol.replace(/\.(A|B)$/i, '-$1');
}

async function fetchChart(symbol, range, interval, fetchImpl) {
  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(toYahooSymbol(symbol))}` +
    `?range=${range}&interval=${interval}`;
  const json = await fetchJson(fetchImpl, url, {
    timeoutMs: 2500,
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) StockTracker/1.0' }
  });
  const result = json?.chart?.result?.[0];
  if (!result) throw new Error('Yahoo: no chart result');
  return result;
}

function finite(values) {
  return (values || []).filter((v) => typeof v === 'number' && Number.isFinite(v));
}

export async function fetchQuote(symbol, { fetchImpl }) {
  const result = await fetchChart(symbol, '5d', '1h', fetchImpl);
  const meta = result.meta || {};
  const q = result.indicators?.quote?.[0] || {};
  const closes = finite(q.close);
  const highs = finite(q.high);
  const lows = finite(q.low);
  const price = toNumber(meta.regularMarketPrice) ?? closes[closes.length - 1];
  if (price === undefined || price === null) throw new Error('Yahoo: no price');
  return {
    name: meta.shortName || meta.longName || null,
    currency: meta.currency,
    price,
    previousClose: toNumber(meta.chartPreviousClose) ?? toNumber(meta.previousClose) ?? closes[0] ?? price,
    dayHigh: toNumber(meta.regularMarketDayHigh) ?? (highs.length ? Math.max(...highs) : price),
    dayLow: toNumber(meta.regularMarketDayLow) ?? (lows.length ? Math.min(...lows) : price),
    volume: toNumber(meta.regularMarketVolume) ?? finite(q.volume).reduce((a, b) => a + b, 0),
    sparkline: closes.slice(-16),
    timestamp: Date.now()
  };
}

export async function fetchHistory(symbol, range, { fetchImpl }) {
  const params = RANGE_PARAMS[range] || RANGE_PARAMS['1M'];
  const result = await fetchChart(symbol, params.range, params.interval, fetchImpl);
  const timestamps = result.timestamp || [];
  const q = result.indicators?.quote?.[0] || {};
  const points = [];
  for (let i = 0; i < timestamps.length; i += 1) {
    const close = q.close?.[i];
    if (typeof close !== 'number' || !Number.isFinite(close)) continue;
    const open = typeof q.open?.[i] === 'number' ? q.open[i] : close;
    points.push({
      timestamp: timestamps[i] * 1000,
      open,
      high: typeof q.high?.[i] === 'number' ? q.high[i] : Math.max(open, close),
      low: typeof q.low?.[i] === 'number' ? q.low[i] : Math.min(open, close),
      close,
      volume: typeof q.volume?.[i] === 'number' ? q.volume[i] : 0
    });
  }
  return { name: result.meta?.shortName || null, currency: result.meta?.currency, points };
}

/** USD -> currency rate (units per USD), e.g. JPY=X. */
export async function fetchFxRate(currency, { fetchImpl }) {
  const result = await fetchChart(`${currency}=X`, '1d', '15m', fetchImpl);
  const rate = toNumber(result?.meta?.regularMarketPrice);
  if (!rate || rate <= 0) throw new Error('Yahoo: invalid FX rate');
  return rate;
}
