/**
 * Market data engine with optional Yahoo Finance live fetch and
 * deterministic + time-evolving simulated market fallback.
 */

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
  'AIR.PA': { name: 'Airbus SE', sector: 'Industrial', basePrice: 148.60, volatility: 0.018, currency: 'EUR' }
};

const SECTORS = ['Technology', 'Financials', 'Healthcare', 'Consumer', 'Industrial', 'Energy', 'ETF'];

const CACHE_TTL_MS = 25_000;
const FX_CACHE_TTL_MS = 60_000;
const DEFAULT_USD_TO_EUR = 0.9245;
const quoteCache = new Map();
const historyCache = new Map();
let fxCache = null;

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
    volatility: 0.014 + ((h % 18) / 1000)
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

function toYahooSymbol(symbol) {
  return symbol.replace(/\.(A|B)$/i, '-$1');
}

async function fetchYahooChart(symbol, range = '1d', interval = '15m') {
  const yahooSymbol = symbol.includes('=') ? symbol : toYahooSymbol(symbol);
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol)}?range=${range}&interval=${interval}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) StockTracker/1.0'
      }
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const json = await res.json();
    const result = json?.chart?.result?.[0];
    if (!result) {
      throw new Error('No chart result');
    }
    return result;
  } finally {
    clearTimeout(timer);
  }
}

export async function getUsdToEurRate(mode = 'auto') {
  if (mode === 'simulated') {
    return { rate: DEFAULT_USD_TO_EUR, source: 'simulated', updatedAt: Date.now() };
  }
  if (fxCache && Date.now() - fxCache.ts < FX_CACHE_TTL_MS) {
    return fxCache.data;
  }
  try {
    const result = await fetchYahooChart('EUR=X', '1d', '15m');
    const rateVal = Number(result?.meta?.regularMarketPrice);
    if (!Number.isFinite(rateVal) || rateVal <= 0) {
      throw new Error('Invalid FX rate');
    }
    const data = { rate: Math.round(rateVal * 10000) / 10000, source: 'live', updatedAt: Date.now() };
    fxCache = { ts: Date.now(), data };
    return data;
  } catch {
    return { rate: DEFAULT_USD_TO_EUR, source: 'simulated', fallbackFromLive: true, updatedAt: Date.now() };
  }
}

function conversionMultiplier(nativeCurrency, targetCurrency, usdToEurRate) {
  const from = normalizeCurrency(nativeCurrency);
  const to = normalizeCurrency(targetCurrency);
  if (from === to) return 1;
  if (from === 'USD' && to === 'EUR') return usdToEurRate;
  if (from === 'EUR' && to === 'USD') return 1 / usdToEurRate;
  return 1;
}

function convertQuoteToCurrency(quote, targetCurrency, usdToEurRate) {
  const nativeCurrency = normalizeCurrency(quote.currency);
  const to = normalizeCurrency(targetCurrency);
  const mult = conversionMultiplier(nativeCurrency, to, usdToEurRate);
  if (mult === 1) {
    return { ...quote, currency: to, nativeCurrency, fxRate: usdToEurRate };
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
    fxRate: usdToEurRate
  };
}

function convertHistoryToCurrency(history, targetCurrency, usdToEurRate) {
  const nativeCurrency = normalizeCurrency(history.currency);
  const to = normalizeCurrency(targetCurrency);
  const mult = conversionMultiplier(nativeCurrency, to, usdToEurRate);
  if (mult === 1) {
    return { ...history, currency: to, nativeCurrency, fxRate: usdToEurRate };
  }
  return {
    ...history,
    currency: to,
    nativeCurrency,
    fxRate: usdToEurRate,
    points: (history.points || []).map((pt) => ({
      ...pt,
      open: round2(pt.open * mult),
      high: round2(pt.high * mult),
      low: round2(pt.low * mult),
      close: round2(pt.close * mult)
    }))
  };
}

export async function getQuote(symbol, mode = 'auto', targetCurrency = 'USD') {
  const clean = normalizeSymbol(symbol);
  if (!clean) {
    throw new Error('Invalid ticker symbol');
  }
  const currency = normalizeCurrency(targetCurrency);
  const fxInfo = await getUsdToEurRate(mode);
  const cacheKey = `${clean}:${mode}`;
  const cached = quoteCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS && mode !== 'simulated') {
    return convertQuoteToCurrency(cached.data, currency, fxInfo.rate);
  }

  if (mode === 'simulated') {
    return convertQuoteToCurrency(buildSimulatedQuote(clean), currency, fxInfo.rate);
  }

  try {
    const result = await fetchYahooChart(clean, '5d', '1h');
    const meta = result.meta || {};
    const localMeta = getSymbolMeta(clean);
    const quote = result.indicators?.quote?.[0] || {};
    const closes = (quote.close || []).filter((v) => typeof v === 'number' && Number.isFinite(v));
    const highs = (quote.high || []).filter((v) => typeof v === 'number' && Number.isFinite(v));
    const lows = (quote.low || []).filter((v) => typeof v === 'number' && Number.isFinite(v));
    const volumes = (quote.volume || []).filter((v) => typeof v === 'number' && Number.isFinite(v));

    const price = round2(meta.regularMarketPrice ?? closes[closes.length - 1] ?? localMeta.basePrice);
    const previousClose = round2(meta.chartPreviousClose ?? meta.previousClose ?? closes[0] ?? price);
    const change = round2(price - previousClose);
    const changePercent = previousClose ? round2((change / previousClose) * 100) : 0;
    const sparkline = closes.slice(-16).map(round2);

    const data = {
      symbol: clean,
      name: meta.shortName || meta.longName || localMeta.name,
      sector: localMeta.sector,
      price,
      previousClose,
      change,
      changePercent,
      dayHigh: round2(meta.regularMarketDayHigh ?? (highs.length ? Math.max(...highs) : price)),
      dayLow: round2(meta.regularMarketDayLow ?? (lows.length ? Math.min(...lows) : price)),
      volume: meta.regularMarketVolume ?? volumes.reduce((a, b) => a + b, 0),
      sparkline: sparkline.length >= 2 ? sparkline : [previousClose, price],
      currency: normalizeCurrency(meta.currency || localMeta.currency || 'USD'),
      source: 'live',
      updatedAt: Date.now()
    };
    quoteCache.set(cacheKey, { ts: Date.now(), data });
    return convertQuoteToCurrency(data, currency, fxInfo.rate);
  } catch {
    const fallback = buildSimulatedQuote(clean);
    return convertQuoteToCurrency(
      { ...fallback, fallbackFromLive: mode === 'auto' || mode === 'live' },
      currency,
      fxInfo.rate
    );
  }
}

export async function getQuotes(symbols, mode = 'auto', targetCurrency = 'USD') {
  const unique = [...new Set(symbols.map(normalizeSymbol).filter(Boolean))];
  const results = await Promise.all(unique.map((sym) => getQuote(sym, mode, targetCurrency)));
  return results;
}

export async function getHistory(symbol, range = '1M', mode = 'auto', targetCurrency = 'USD') {
  const clean = normalizeSymbol(symbol);
  if (!clean) {
    throw new Error('Invalid ticker symbol');
  }
  const currency = normalizeCurrency(targetCurrency);
  const fxInfo = await getUsdToEurRate(mode);
  const safeRange = RANGE_CONFIG[range] ? range : '1M';
  const cacheKey = `${clean}:${safeRange}:${mode}`;
  const cached = historyCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS && mode !== 'simulated') {
    return convertHistoryToCurrency(cached.data, currency, fxInfo.rate);
  }

  if (mode === 'simulated') {
    return convertHistoryToCurrency(buildSimulatedHistory(clean, safeRange), currency, fxInfo.rate);
  }

  const cfg = RANGE_CONFIG[safeRange];
  try {
    const result = await fetchYahooChart(clean, cfg.yahooRange, cfg.yahooInterval);
    const timestamps = result.timestamp || [];
    const quote = result.indicators?.quote?.[0] || {};
    const localMeta = getSymbolMeta(clean);
    const points = [];

    for (let i = 0; i < timestamps.length; i += 1) {
      const close = quote.close?.[i];
      if (typeof close !== 'number' || !Number.isFinite(close)) continue;
      const open = typeof quote.open?.[i] === 'number' ? quote.open[i] : close;
      const high = typeof quote.high?.[i] === 'number' ? quote.high[i] : Math.max(open, close);
      const low = typeof quote.low?.[i] === 'number' ? quote.low[i] : Math.min(open, close);
      const volume = typeof quote.volume?.[i] === 'number' ? quote.volume[i] : 0;
      points.push({
        timestamp: timestamps[i] * 1000,
        open: round2(open),
        high: round2(high),
        low: round2(low),
        close: round2(close),
        volume
      });
    }

    if (points.length < 2) {
      throw new Error('Insufficient history points');
    }

    const data = {
      symbol: clean,
      name: result.meta?.shortName || localMeta.name,
      sector: localMeta.sector,
      range: safeRange,
      currency: normalizeCurrency(result.meta?.currency || localMeta.currency || 'USD'),
      source: 'live',
      points
    };
    historyCache.set(cacheKey, { ts: Date.now(), data });
    return convertHistoryToCurrency(data, currency, fxInfo.rate);
  } catch {
    const fallback = buildSimulatedHistory(clean, safeRange);
    return convertHistoryToCurrency({ ...fallback, fallbackFromLive: true }, currency, fxInfo.rate);
  }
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
  if (normalized && !seen.has(normalized) && /^[A-Z][A-Z0-9.-]{0,9}$/.test(normalized)) {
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
