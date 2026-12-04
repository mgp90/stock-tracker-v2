/**
 * Market data engine: live quotes/history from Twelve Data (US), EODHD (Japan/Europe)
 * and Yahoo Finance, with a deterministic, time-evolving simulated market as last fallback.
 */
import { createMarketCache } from './providers/cache.js';
import { parseSymbol, normalizeNativeCurrency, DEFAULT_RATES_PER_USD } from './providers/symbols.js';
import * as twelveData from './providers/twelvedata.js';
import * as eodhd from './providers/eodhd.js';
import * as yahoo from './providers/yahoo.js';

const CATALOG = {
  AAPL: { name: 'Apple Inc.', sector: 'Technology', basePrice: 229.40, volatility: 0.016 },
  MSFT: { name: 'Microsoft Corp.', sector: 'Technology', basePrice: 428.15, volatility: 0.015 },
  NVDA: { name: 'NVIDIA Corp.', sector: 'Technology', basePrice: 138.60, volatility: 0.032 },
  GOOGL: { name: 'Alphabet Inc.', sector: 'Communication', basePrice: 176.25, volatility: 0.018 },
  AMZN: { name: 'Amazon.com Inc.', sector: 'Consumer', basePrice: 207.80, volatility: 0.020 },
  META: { name: 'Meta Platforms Inc.', sector: 'Communication', basePrice: 589.30, volatility: 0.023 },
  TSLA: { name: 'Tesla Inc.', sector: 'Consumer', basePrice: 342.50, volatility: 0.038 },
  SPY: { name: 'SPDR S&P 500 ETF', sector: 'ETF', basePrice: 598.40, volatility: 0.009 },
  QQQ: { name: 'Invesco QQQ Trust', sector: 'ETF', basePrice: 511.20, volatility: 0.012 },
  VOO: { name: 'Vanguard S&P 500 ETF', sector: 'ETF', basePrice: 549.10, volatility: 0.009 },
  BRK_B: { name: 'Berkshire Hathaway B', sector: 'Financials', basePrice: 468.90, volatility: 0.010 },
  'BRK.B': { name: 'Berkshire Hathaway B', sector: 'Financials', basePrice: 468.90, volatility: 0.010 },
  JPM: { name: 'JPMorgan Chase & Co.', sector: 'Financials', basePrice: 244.75, volatility: 0.014 },
  V: { name: 'Visa Inc.', sector: 'Financials', basePrice: 312.60, volatility: 0.012 },
  AMD: { name: 'Advanced Micro Devices', sector: 'Technology', basePrice: 141.80, volatility: 0.030 },
  NFLX: { name: 'Netflix Inc.', sector: 'Communication', basePrice: 882.40, volatility: 0.024 },
  COST: { name: 'Costco Wholesale', sector: 'Consumer', basePrice: 954.20, volatility: 0.013 },
  PLTR: { name: 'Palantir Technologies', sector: 'Technology', basePrice: 66.40, volatility: 0.036 },
  DIS: { name: 'Walt Disney Co.', sector: 'Communication', basePrice: 115.90, volatility: 0.018 },
  AVGO: { name: 'Broadcom Inc.', sector: 'Technology', basePrice: 171.30, volatility: 0.025 },
  LLY: { name: 'Eli Lilly & Co.', sector: 'Healthcare', basePrice: 814.50, volatility: 0.019 },
  UNH: { name: 'UnitedHealth Group', sector: 'Healthcare', basePrice: 604.20, volatility: 0.014 },
  XOM: { name: 'Exxon Mobil Corp.', sector: 'Energy', basePrice: 118.40, volatility: 0.015 },
  'ASML.AS': { name: 'ASML Holding N.V.', sector: 'Technology', basePrice: 668.50, volatility: 0.024, currency: 'EUR' },
  'SAP.DE': { name: 'SAP SE', sector: 'Technology', basePrice: 234.80, volatility: 0.017, currency: 'EUR' },
  'MC.PA': { name: 'LVMH Moet Hennessy', sector: 'Consumer', basePrice: 632.40, volatility: 0.020, currency: 'EUR' },
  'SIE.DE': { name: 'Siemens AG', sector: 'Industrial', basePrice: 189.20, volatility: 0.016, currency: 'EUR' },
  'AIR.PA': { name: 'Airbus SE', sector: 'Industrial', basePrice: 148.60, volatility: 0.018, currency: 'EUR' },
  '7203.T': { name: 'Toyota Motor Corp.', sector: 'Consumer', basePrice: 2850, volatility: 0.017, currency: 'JPY' },
  '6758.T': { name: 'Sony Group Corp.', sector: 'Technology', basePrice: 3450, volatility: 0.020, currency: 'JPY' },
  '9984.T': { name: 'SoftBank Group Corp.', sector: 'Technology', basePrice: 9200, volatility: 0.032, currency: 'JPY' },
  '8306.T': { name: 'Mitsubishi UFJ Financial', sector: 'Financials', basePrice: 1850, volatility: 0.018, currency: 'JPY' }
};

const SECTORS = ['Technology', 'Financials', 'Healthcare', 'Consumer', 'Industrial', 'Energy', 'ETF'];

const CACHE_TTL_MS = 25_000;

export function normalizeCurrency(raw) {
  return String(raw || '').trim().toUpperCase() === 'EUR' ? 'EUR' : 'USD';
}

function hashString(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function seededRandom(seed) {
  let state = seed >>> 0 || 1;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

export function normalizeSymbol(raw) {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9.-]/g, '')
    .slice(0, 10);
}

export function getSymbolMeta(symbol) {
  const clean = normalizeSymbol(symbol);
  if (CATALOG[clean]) {
    return { symbol: clean, ...CATALOG[clean] };
  }
  const h = hashString(clean || 'STOCK');
  return {
    symbol: clean,
    name: `${clean} Corp.`,
    sector: SECTORS[h % SECTORS.length],
    basePrice: 35 + (h % 380) + ((h % 97) / 100),
    volatility: 0.014 + ((h % 18) / 1000),
    currency: normalizeNativeCurrency(parseSymbol(clean).currency)?.currency || 'USD'
  };
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

const RANGE_CONFIG = {
  '1D': { count: 48, stepMs: 15 * 60 * 1000, yahooRange: '1d', yahooInterval: '15m' },
  '1W': { count: 56, stepMs: 3 * 60 * 60 * 1000, yahooRange: '5d', yahooInterval: '1h' },
  '1M': { count: 30, stepMs: 24 * 60 * 60 * 1000, yahooRange: '1mo', yahooInterval: '1d' },
  '3M': { count: 65, stepMs: 24 * 60 * 60 * 1000, yahooRange: '3mo', yahooInterval: '1d' },
  '1Y': { count: 52, stepMs: 7 * 24 * 60 * 60 * 1000, yahooRange: '1y', yahooInterval: '1wk' },
  ALL: { count: 60, stepMs: 30 * 24 * 60 * 60 * 1000, yahooRange: '5y', yahooInterval: '1mo' }
};

/**
 * Generates smooth, realistic OHLC history for a symbol and range.
 * Uses a 4-second time bucket for subtle live tick movement on the latest candle.
 */
export function buildSimulatedHistory(symbol, range = '1M', nowMs = Date.now()) {
  const clean = normalizeSymbol(symbol);
  const meta = getSymbolMeta(clean);
  const cfg = RANGE_CONFIG[range] || RANGE_CONFIG['1M'];
  const tickBucket = Math.floor(nowMs / 4000);
  const baseSeed = hashString(`${clean}:${range}`);
  const rng = seededRandom(baseSeed);

  const scaleFactor =
    range === '1D' ? 0.25 :
    range === '1W' ? 0.55 :
    range === '1M' ? 1.0 :
    range === '3M' ? 1.7 :
    range === '1Y' ? 3.2 : 5.5;

  const totalStepVol = (meta.volatility * scaleFactor) / Math.sqrt(cfg.count);
  const returns = [];
  let drift = ((baseSeed % 17) - 7) * 0.0004;

  for (let i = 0; i < cfg.count; i += 1) {
    const u1 = Math.max(rng(), 1e-6);
    const u2 = rng();
    const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    returns.push(drift + z * totalStepVol);
  }

  // Anchor final close near meta.basePrice + live micro-tick oscillation
  let price = meta.basePrice * 0.92;
  const rawSeries = [];
  for (let i = 0; i < cfg.count; i += 1) {
    const open = price;
    const close = Math.max(1, open * (1 + returns[i]));
    const spread = Math.max(0.05, Math.abs(close - open) + open * totalStepVol * (0.4 + rng() * 0.8));
    const high = Math.max(open, close) + spread * 0.45;
    const low = Math.max(0.5, Math.min(open, close) - spread * 0.45);
    const volume = Math.round((800_000 + (baseSeed % 9_000_000)) * (0.6 + rng() * 0.9));
    rawSeries.push({ open, high, low, close, volume });
    price = close;
  }

  // Re-normalize series so the terminal price stays close to meta.basePrice
  const scale = meta.basePrice / rawSeries[rawSeries.length - 1].close;
  const liveRng = seededRandom(hashString(`${clean}:tick:${tickBucket}`));
  const microTick = 1 + (liveRng() - 0.495) * meta.volatility * 0.22;

  const alignedNow = nowMs - (nowMs % 4000);
  const points = rawSeries.map((bar, idx) => {
    const isLast = idx === rawSeries.length - 1;
    const factor = isLast ? scale * microTick : scale;
    const timestamp = alignedNow - (rawSeries.length - 1 - idx) * cfg.stepMs;
    const open = round2(bar.open * scale);
    const close = round2(bar.close * factor);
    const high = round2(Math.max(open, close, bar.high * scale));
    const low = round2(Math.min(open, close, bar.low * scale));
    return { timestamp, open, high, low, close, volume: bar.volume };
  });

  return {
    symbol: clean,
    name: meta.name,
    sector: meta.sector,
    range,
    currency: meta.currency || 'USD',
    source: 'simulated',
    points
  };
}

export function buildSimulatedQuote(symbol, nowMs = Date.now()) {
  const clean = normalizeSymbol(symbol);
  const meta = getSymbolMeta(clean);
  const intraday = buildSimulatedHistory(clean, '1D', nowMs);
  const weekly = buildSimulatedHistory(clean, '1W', nowMs);
  const points = intraday.points;
  const latest = points[points.length - 1];
  const prevClose = points[0].open;
  const price = latest.close;
  const change = round2(price - prevClose);
  const changePercent = prevClose ? round2((change / prevClose) * 100) : 0;

  let dayHigh = -Infinity;
  let dayLow = Infinity;
  let volume = 0;
  for (const p of points) {
    if (p.high > dayHigh) dayHigh = p.high;
    if (p.low < dayLow) dayLow = p.low;
    volume += Math.round(p.volume / 10);
  }

  const sparkStep = Math.max(1, Math.floor(weekly.points.length / 16));
  const sparkline = weekly.points
    .filter((_, idx) => idx % sparkStep === 0 || idx === weekly.points.length - 1)
    .map((p) => p.close);

  return {
    symbol: clean,
    name: meta.name,
    sector: meta.sector,
    price,
    previousClose: round2(prevClose),
    change,
    changePercent,
    dayHigh: round2(dayHigh),
    dayLow: round2(dayLow),
    volume,
    sparkline,
    currency: meta.currency || 'USD',
    source: 'simulated',
    updatedAt: nowMs
  };
}

// ---------------------------------------------------------------------------
// Live data: provider chain with shared cache and quota tracking
//
//   US tickers:            Twelve Data -> Yahoo -> simulated
//   Japan / Europe:        EODHD       -> Yahoo -> simulated
//   FX (USD -> X):         Twelve Data -> Yahoo -> default rates
// ---------------------------------------------------------------------------

const PROVIDER_LIMITS = {
  // Free plans, with a little headroom because counters are approximate
  twelvedata: { perMinute: 8, perDay: 780 },
  eodhd: { perMinute: 20, perDay: 20 }
};

const QUOTE_TTL_MS = {
  twelvedata: 5 * 60 * 1000,
  eodhd: 3 * 60 * 60 * 1000, // only 20 calls/day: refresh rarely
  yahoo: 60 * 1000
};

const HISTORY_TTL_MS = {
  '1D': 15 * 60 * 1000,
  '1W': 60 * 60 * 1000,
  '1M': 12 * 60 * 60 * 1000,
  '3M': 12 * 60 * 60 * 1000,
  '1Y': 12 * 60 * 60 * 1000,
  ALL: 12 * 60 * 60 * 1000
};

const FX_TTL_MS = 60 * 60 * 1000;

const config = {
  twelveDataKey: '',
  eodhdKey: '',
  kv: null,
  fetchImpl: (...args) => fetch(...args)
};
let cache = createMarketCache(null);

/**
 * Sets API keys, the KV namespace used as shared cache, and (for tests) the fetch function.
 * Safe to call on every request: the cache is only rebuilt when the KV binding changes.
 */
export function configureMarketData({ twelveDataKey, eodhdKey, kv, fetchImpl } = {}) {
  if (twelveDataKey !== undefined) config.twelveDataKey = String(twelveDataKey || '');
  if (eodhdKey !== undefined) config.eodhdKey = String(eodhdKey || '');
  if (fetchImpl !== undefined) config.fetchImpl = fetchImpl || ((...args) => fetch(...args));
  if (kv !== undefined && kv !== config.kv) {
    config.kv = kv || null;
    cache = createMarketCache(config.kv);
  }
}

/** Clears configuration and cached data. Intended for tests. */
export function resetMarketData() {
  config.twelveDataKey = '';
  config.eodhdKey = '';
  config.kv = null;
  config.fetchImpl = (...args) => fetch(...args);
  cache = createMarketCache(null);
}

export function getProviderStatus() {
  return {
    twelvedata: Boolean(config.twelveDataKey),
    eodhd: Boolean(config.eodhdKey),
    yahoo: true,
    sharedCache: Boolean(config.kv)
  };
}

function providerOptions(apiKey) {
  return { apiKey, fetchImpl: config.fetchImpl };
}

// --- FX ---------------------------------------------------------------------

/**
 * Returns { rates: { USD: 1, EUR: x, ... } (units per USD), source }.
 * source is 'live' when every requested rate came from a provider.
 */
export async function getFxRates(mode = 'auto', currencies = ['EUR']) {
  const wanted = [...new Set(currencies.filter((c) => c && c !== 'USD' && DEFAULT_RATES_PER_USD[c]))];
  const rates = { USD: 1 };
  if (mode === 'simulated') {
    for (const c of wanted) rates[c] = DEFAULT_RATES_PER_USD[c];
    return { rates, source: 'simulated' };
  }

  let missing = [];
  for (const c of wanted) {
    const cached = await cache.get(`fx:${c}`);
    if (cached) rates[c] = cached;
    else missing.push(c);
  }

  if (missing.length && config.twelveDataKey) {
    const granted = await cache.reserve('twelvedata', missing.length, PROVIDER_LIMITS.twelvedata);
    const batch = missing.slice(0, granted);
    if (batch.length) {
      try {
        const fetched = await twelveData.fetchFxRates(batch, providerOptions(config.twelveDataKey));
        for (const [c, rate] of fetched) {
          rates[c] = rate;
          await cache.set(`fx:${c}`, rate, FX_TTL_MS);
        }
      } catch {
        // fall through to Yahoo
      }
    }
    missing = missing.filter((c) => !rates[c]);
  }

  await Promise.all(
    missing.map(async (c) => {
      try {
        const rate = await yahoo.fetchFxRate(c, { fetchImpl: config.fetchImpl });
        rates[c] = rate;
        await cache.set(`fx:${c}`, rate, FX_TTL_MS, { persist: false });
      } catch {
        // default below
      }
    })
  );

  let allLive = true;
  for (const c of wanted) {
    if (!rates[c]) {
      rates[c] = DEFAULT_RATES_PER_USD[c];
      allLive = false;
    }
  }
  return { rates, source: allLive ? 'live' : 'simulated' };
}

export async function getUsdToEurRate(mode = 'auto') {
  const { rates, source } = await getFxRates(mode, ['EUR']);
  const rate = Math.round(rates.EUR * 10000) / 10000;
  return source === 'live'
    ? { rate, source, updatedAt: Date.now() }
    : { rate, source: 'simulated', fallbackFromLive: mode !== 'simulated', updatedAt: Date.now() };
}

// --- Currency conversion ----------------------------------------------------

function conversionMultiplier(nativeCurrency, targetCurrency, rates) {
  if (nativeCurrency === targetCurrency) return 1;
  const from = rates[nativeCurrency] || DEFAULT_RATES_PER_USD[nativeCurrency] || 1;
  const to = rates[targetCurrency] || DEFAULT_RATES_PER_USD[targetCurrency] || 1;
  return to / from;
}

function convertQuoteToCurrency(quote, targetCurrency, rates) {
  const nativeCurrency = quote.currency || 'USD';
  const to = normalizeCurrency(targetCurrency);
  const fxRate = rates.EUR || DEFAULT_RATES_PER_USD.EUR;
  const mult = conversionMultiplier(nativeCurrency, to, rates);
  if (mult === 1) {
    return { ...quote, currency: to, nativeCurrency, fxRate };
  }
  const price = round2(quote.price * mult);
  const previousClose = round2(quote.previousClose * mult);
  const change = round2(price - previousClose);
  const changePercent = previousClose ? round2((change / previousClose) * 100) : quote.changePercent;
  return {
    ...quote,
    price,
    previousClose,
    change,
    changePercent,
    dayHigh: round2(quote.dayHigh * mult),
    dayLow: round2(quote.dayLow * mult),
    sparkline: Array.isArray(quote.sparkline) ? quote.sparkline.map((v) => round2(v * mult)) : quote.sparkline,
    currency: to,
    nativeCurrency,
    fxRate
  };
}

function convertHistoryToCurrency(history, targetCurrency, rates) {
  const nativeCurrency = history.currency || 'USD';
  const to = normalizeCurrency(targetCurrency);
  const fxRate = rates.EUR || DEFAULT_RATES_PER_USD.EUR;
  const mult = conversionMultiplier(nativeCurrency, to, rates);
  if (mult === 1) {
    return { ...history, currency: to, nativeCurrency, fxRate };
  }
  return {
    ...history,
    currency: to,
    nativeCurrency,
    fxRate,
    points: (history.points || []).map((pt) => ({
      ...pt,
      open: round2(pt.open * mult),
      high: round2(pt.high * mult),
      low: round2(pt.low * mult),
      close: round2(pt.close * mult)
    }))
  };
}

// --- Normalizing provider data -----------------------------------------------

function resolveCurrency(symbol, reported) {
  return (
    normalizeNativeCurrency(reported) ||
    normalizeNativeCurrency(parseSymbol(symbol).currency) || { currency: 'USD', scale: 1 }
  );
}

async function finalizeQuote(symbol, raw, provider) {
  const meta = getSymbolMeta(symbol);
  const { currency, scale } = resolveCurrency(symbol, raw.currency);
  const price = round2(raw.price * scale);
  const previousClose = round2(raw.previousClose * scale);
  const change = round2(price - previousClose);

  let sparkline = (raw.sparkline || []).map((v) => round2(v * scale));
  if (sparkline.length < 2) {
    // Reuse a cached 1W history if one exists; never spend quota on a sparkline
    const weekly = await cache.get(`h:${symbol}:1W`);
    sparkline = weekly?.points?.length >= 2 ? weekly.points.slice(-16).map((p) => p.close) : [previousClose, price];
  }

  return {
    symbol,
    name: raw.name || meta.name,
    sector: meta.sector,
    price,
    previousClose,
    change,
    changePercent: previousClose ? round2((change / previousClose) * 100) : 0,
    dayHigh: round2(raw.dayHigh * scale),
    dayLow: round2(raw.dayLow * scale),
    volume: raw.volume || 0,
    sparkline,
    currency,
    source: 'live',
    provider,
    updatedAt: raw.timestamp || Date.now()
  };
}

function finalizeHistory(symbol, range, raw, provider) {
  const meta = getSymbolMeta(symbol);
  const { currency, scale } = resolveCurrency(symbol, raw.currency);
  const points = raw.points.map((p) => ({
    timestamp: p.timestamp,
    open: round2(p.open * scale),
    high: round2(p.high * scale),
    low: round2(p.low * scale),
    close: round2(p.close * scale),
    volume: p.volume
  }));
  return {
    symbol,
    name: raw.name || meta.name,
    sector: meta.sector,
    range,
    currency,
    source: 'live',
    provider,
    points
  };
}

// --- Quotes -----------------------------------------------------------------

async function fillFromTwelveData(symbols, results) {
  if (!config.twelveDataKey || !symbols.length) return;
  const granted = await cache.reserve('twelvedata', symbols.length, PROVIDER_LIMITS.twelvedata);
  const batch = symbols.slice(0, granted);
  if (!batch.length) return;
  try {
    const raw = await twelveData.fetchQuotes(
      batch.map((s) => parseSymbol(s).twelveData),
      providerOptions(config.twelveDataKey)
    );
    for (const sym of batch) {
      const entry = raw.get(parseSymbol(sym).twelveData);
      if (!entry) continue;
      const quote = await finalizeQuote(sym, entry, 'twelvedata');
      results.set(sym, quote);
      await cache.set(`q:${sym}`, quote, QUOTE_TTL_MS.twelvedata);
    }
  } catch {
    // fall through to the next provider
  }
}

async function fillFromEodhd(symbols, results) {
  if (!config.eodhdKey || !symbols.length) return;
  const granted = await cache.reserve('eodhd', symbols.length, PROVIDER_LIMITS.eodhd);
  const batch = symbols.slice(0, granted);
  if (!batch.length) return;
  try {
    const raw = await eodhd.fetchQuotes(
      batch.map((s) => parseSymbol(s).eodhd),
      providerOptions(config.eodhdKey)
    );
    for (const sym of batch) {
      const entry = raw.get(parseSymbol(sym).eodhd.toUpperCase());
      if (!entry) continue;
      const quote = await finalizeQuote(sym, entry, 'eodhd');
      results.set(sym, quote);
      await cache.set(`q:${sym}`, quote, QUOTE_TTL_MS.eodhd);
    }
  } catch {
    // fall through to the next provider
  }
}

async function fillFromYahoo(symbols, results) {
  await Promise.all(
    symbols.map(async (sym) => {
      try {
        const raw = await yahoo.fetchQuote(sym, { fetchImpl: config.fetchImpl });
        const quote = await finalizeQuote(sym, raw, 'yahoo');
        results.set(sym, quote);
        // Yahoo costs no quota: keep it in memory only to save KV writes
        await cache.set(`q:${sym}`, quote, QUOTE_TTL_MS.yahoo, { persist: false });
      } catch {
        // simulated fallback below
      }
    })
  );
}

export async function getQuotes(symbols, mode = 'auto', targetCurrency = 'USD') {
  const unique = [...new Set(symbols.map(normalizeSymbol).filter(Boolean))];
  const currency = normalizeCurrency(targetCurrency);
  const results = new Map();

  if (mode === 'simulated') {
    for (const sym of unique) results.set(sym, buildSimulatedQuote(sym));
  } else {
    for (const sym of unique) {
      const cached = await cache.get(`q:${sym}`);
      if (cached) results.set(sym, cached);
    }

    const pending = unique.filter((s) => !results.has(s));
    await Promise.all([
      fillFromTwelveData(pending.filter((s) => parseSymbol(s).region === 'US'), results),
      fillFromEodhd(pending.filter((s) => parseSymbol(s).region !== 'US'), results)
    ]);
    await fillFromYahoo(unique.filter((s) => !results.has(s)), results);

    for (const sym of unique) {
      if (!results.has(sym)) results.set(sym, { ...buildSimulatedQuote(sym), fallbackFromLive: true });
    }
  }

  const nativeCurrencies = [...results.values()].map((q) => q.currency);
  const { rates } = await getFxRates(mode, ['EUR', currency, ...nativeCurrencies]);
  return unique.map((sym) => convertQuoteToCurrency(results.get(sym), currency, rates));
}

export async function getQuote(symbol, mode = 'auto', targetCurrency = 'USD') {
  const clean = normalizeSymbol(symbol);
  if (!clean) {
    throw new Error('Invalid ticker symbol');
  }
  const [quote] = await getQuotes([clean], mode, targetCurrency);
  return quote;
}

// --- History ----------------------------------------------------------------

async function fetchLiveHistory(symbol, range) {
  const info = parseSymbol(symbol);

  if (info.region === 'US' && config.twelveDataKey) {
    if ((await cache.reserve('twelvedata', 1, PROVIDER_LIMITS.twelvedata)) === 1) {
      try {
        const raw = await twelveData.fetchHistory(info.twelveData, range, providerOptions(config.twelveDataKey));
        if (raw.points.length >= 2) {
          const data = finalizeHistory(symbol, range, raw, 'twelvedata');
          await cache.set(`h:${symbol}:${range}`, data, HISTORY_TTL_MS[range]);
          return data;
        }
      } catch {
        // next provider
      }
    }
  }

  if (info.region !== 'US' && config.eodhdKey && eodhd.supportsHistoryRange(range)) {
    if ((await cache.reserve('eodhd', 1, PROVIDER_LIMITS.eodhd)) === 1) {
      try {
        const raw = await eodhd.fetchHistory(info.eodhd, range, providerOptions(config.eodhdKey));
        if (raw.points.length >= 2) {
          const data = finalizeHistory(symbol, range, raw, 'eodhd');
          await cache.set(`h:${symbol}:${range}`, data, HISTORY_TTL_MS[range]);
          return data;
        }
      } catch {
        // next provider
      }
    }
  }

  try {
    const raw = await yahoo.fetchHistory(symbol, range, { fetchImpl: config.fetchImpl });
    if (raw.points.length >= 2) {
      const data = finalizeHistory(symbol, range, raw, 'yahoo');
      await cache.set(`h:${symbol}:${range}`, data, Math.min(HISTORY_TTL_MS[range], CACHE_TTL_MS), {
        persist: false
      });
      return data;
    }
  } catch {
    // simulated fallback
  }
  return null;
}

export async function getHistory(symbol, range = '1M', mode = 'auto', targetCurrency = 'USD') {
  const clean = normalizeSymbol(symbol);
  if (!clean) {
    throw new Error('Invalid ticker symbol');
  }
  const currency = normalizeCurrency(targetCurrency);
  const safeRange = RANGE_CONFIG[range] ? range : '1M';

  let data;
  if (mode === 'simulated') {
    data = buildSimulatedHistory(clean, safeRange);
  } else {
    data =
      (await cache.get(`h:${clean}:${safeRange}`)) ||
      (await fetchLiveHistory(clean, safeRange)) || {
        ...buildSimulatedHistory(clean, safeRange),
        fallbackFromLive: true
      };
  }

  const { rates } = await getFxRates(mode, ['EUR', currency, data.currency]);
  return convertHistoryToCurrency(data, currency, rates);
}

export function searchTickers(query = '') {
  const q = String(query || '').trim().toUpperCase();
  const seen = new Set();
  const matches = [];

  for (const [sym, info] of Object.entries(CATALOG)) {
    if (sym === 'BRK_B') continue;
    if (seen.has(sym)) continue;
    if (!q || sym.includes(q) || info.name.toUpperCase().includes(q) || info.sector.toUpperCase().includes(q)) {
      seen.add(sym);
      matches.push({
        symbol: sym,
        name: info.name,
        sector: info.sector,
        price: info.basePrice
      });
    }
  }

  const normalized = normalizeSymbol(q);
  if (normalized && !seen.has(normalized) && /^[A-Z0-9][A-Z0-9.-]{0,9}$/.test(normalized)) {
    const meta = getSymbolMeta(normalized);
    matches.push({
      symbol: normalized,
      name: meta.name,
      sector: meta.sector,
      price: round2(meta.basePrice),
      custom: true
    });
  }

  return matches.slice(0, 12);
}
