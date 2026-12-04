import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { configureMarketData, resetMarketData, getQuotes, getHistory, getFxRates } from '../lib/marketData.js';
import { parseSymbol } from '../lib/providers/symbols.js';

afterEach(() => resetMarketData());

function memoryKv(store = new Map()) {
  return {
    store,
    async get(key, type) {
      if (!store.has(key)) return null;
      const value = store.get(key);
      return type === 'json' ? JSON.parse(value) : value;
    },
    async put(key, value) {
      store.set(key, String(value));
    }
  };
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** Fake fetch: `routes` maps a URL substring to a handler returning a Response. Records every call. */
function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url: String(url), headers: init.headers || {} });
    for (const [needle, handler] of Object.entries(routes)) {
      if (String(url).includes(needle)) return handler(String(url));
    }
    return json({ error: 'no route' }, 500);
  };
  fn.calls = calls;
  return fn;
}

const tdQuote = (symbol, close, prev) => ({
  symbol,
  name: `${symbol} Inc.`,
  currency: 'USD',
  close: String(close),
  previous_close: String(prev),
  high: String(close + 1),
  low: String(close - 1),
  volume: '1000',
  timestamp: 1796308200
});

const eodQuote = (code, close, prev) => ({
  code,
  timestamp: 1796331600,
  close,
  previousClose: prev,
  high: close + 10,
  low: close - 10,
  volume: 500
});

test('parseSymbol maps tickers to region, currency and provider codes', () => {
  assert.deepEqual(
    { ...parseSymbol('7203.T') },
    { symbol: '7203.T', base: '7203', region: 'JP', currency: 'JPY', eodhd: '7203.TSE', twelveData: null }
  );
  assert.equal(parseSymbol('SAP.DE').eodhd, 'SAP.XETRA');
  assert.equal(parseSymbol('MC.PA').region, 'EU');
  assert.equal(parseSymbol('SHEL.L').currency, 'GBp');
  const brk = parseSymbol('BRK.B');
  assert.equal(brk.region, 'US');
  assert.equal(brk.twelveData, 'BRK.B');
  assert.equal(brk.eodhd, 'BRK-B.US');
});

test('quotes route US to Twelve Data and Japan/Europe to EODHD, converting to the display currency', async () => {
  const fetchImpl = fakeFetch({
    'api.twelvedata.com/quote': () => json({ AAPL: tdQuote('AAPL', 200, 190), MSFT: tdQuote('MSFT', 400, 410) }),
    'api.twelvedata.com/exchange_rate': () =>
      json({ 'USD/EUR': { symbol: 'USD/EUR', rate: 0.9 }, 'USD/JPY': { symbol: 'USD/JPY', rate: 150 } }),
    'eodhd.com/api/real-time/': () => json([eodQuote('7203.TSE', 3000, 2950), eodQuote('SAP.XETRA', 240, 236)])
  });
  configureMarketData({ twelveDataKey: 'td-key', eodhdKey: 'eod-key', kv: memoryKv(), fetchImpl });

  const quotes = await getQuotes(['AAPL', 'MSFT', '7203.T', 'SAP.DE'], 'auto', 'USD');
  const bySymbol = Object.fromEntries(quotes.map((q) => [q.symbol, q]));

  assert.equal(bySymbol.AAPL.provider, 'twelvedata');
  assert.equal(bySymbol.AAPL.price, 200);
  assert.equal(bySymbol.MSFT.change, -10);
  assert.equal(bySymbol['7203.T'].provider, 'eodhd');
  assert.equal(bySymbol['7203.T'].nativeCurrency, 'JPY');
  assert.equal(bySymbol['7203.T'].currency, 'USD');
  assert.equal(bySymbol['7203.T'].price, 20); // 3000 JPY / 150
  assert.equal(bySymbol['SAP.DE'].provider, 'eodhd');
  assert.equal(bySymbol['SAP.DE'].price, Math.round((240 / 0.9) * 100) / 100);

  const tdCall = fetchImpl.calls.find((c) => c.url.includes('twelvedata.com/quote'));
  assert.equal(tdCall.headers.Authorization, 'apikey td-key');
  assert.ok(!tdCall.url.includes('td-key'), 'Twelve Data key must not be in the URL');
  const eodCall = fetchImpl.calls.find((c) => c.url.includes('eodhd.com'));
  assert.ok(eodCall.url.includes('/real-time/7203.TSE'));
  assert.ok(eodCall.url.includes(`s=${encodeURIComponent('SAP.XETRA')}`));

  // Native EUR stock shown in EUR is not converted
  const eur = await getQuotes(['SAP.DE'], 'auto', 'EUR');
  assert.equal(eur[0].price, 240);

  // Everything is cached now: no further provider calls
  const callsBefore = fetchImpl.calls.length;
  await getQuotes(['AAPL', 'MSFT', '7203.T', 'SAP.DE'], 'auto', 'EUR');
  assert.equal(fetchImpl.calls.length, callsBefore);
});

test('KV is shared between isolates: a fresh instance reads cached quotes without calling providers', async () => {
  const store = new Map();
  const fetchImpl = fakeFetch({
    'api.twelvedata.com/quote': () => json(tdQuote('AAPL', 200, 190)),
    'api.twelvedata.com/exchange_rate': () => json({ symbol: 'USD/EUR', rate: 0.9 })
  });
  configureMarketData({ twelveDataKey: 'k', kv: memoryKv(store), fetchImpl });
  await getQuotes(['AAPL'], 'auto', 'USD');
  const calls = fetchImpl.calls.length;

  configureMarketData({ kv: memoryKv(store) }); // new KV object => new cache instance, empty memory
  const [quote] = await getQuotes(['AAPL'], 'auto', 'USD');
  assert.equal(quote.provider, 'twelvedata');
  assert.equal(fetchImpl.calls.length, calls);
});

test('falls back to Yahoo when a provider fails, then to simulated data', async () => {
  const fetchImpl = fakeFetch({
    'api.twelvedata.com': () => json({ code: 429, message: 'limit', status: 'error' }, 429),
    'finance/chart/AAPL': () =>
      json({
        chart: {
          result: [
            {
              meta: { regularMarketPrice: 201, chartPreviousClose: 199, currency: 'USD', shortName: 'Apple' },
              indicators: { quote: [{ close: [198, 199, 201], high: [], low: [], volume: [] }] }
            }
          ]
        }
      }),
    'finance/chart/SHEL.L': () =>
      json({
        chart: {
          result: [
            {
              meta: { regularMarketPrice: 2650, chartPreviousClose: 2600, currency: 'GBp' },
              indicators: { quote: [{ close: [2600, 2650] }] }
            }
          ]
        }
      })
  });
  configureMarketData({ twelveDataKey: 'k', fetchImpl });

  const quotes = await getQuotes(['AAPL', 'SHEL.L', 'NOPE'], 'auto', 'USD');
  const [aapl, shel, nope] = quotes;
  assert.equal(aapl.provider, 'yahoo');
  assert.equal(aapl.price, 201);
  assert.equal(shel.provider, 'yahoo');
  assert.equal(shel.nativeCurrency, 'GBP'); // pence scaled to pounds
  assert.ok(shel.price > 26 && shel.price < 40);
  assert.equal(nope.source, 'simulated');
  assert.equal(nope.fallbackFromLive, true);
});

test('EODHD free quota (20 calls/day) is never exceeded', async () => {
  const fetchImpl = fakeFetch({
    'eodhd.com/api/real-time/': (url) => {
      const u = new URL(url);
      const codes = [decodeURIComponent(u.pathname.split('/').pop()), ...(u.searchParams.get('s') || '').split(',').filter(Boolean)];
      return json(codes.map((code) => eodQuote(code, 100, 99)));
    }
  });
  configureMarketData({ eodhdKey: 'k', kv: memoryKv(), fetchImpl });

  const symbols = Array.from({ length: 25 }, (_, i) => `X${i}.DE`);
  const quotes = await getQuotes(symbols, 'auto', 'EUR');
  assert.equal(quotes.filter((q) => q.provider === 'eodhd').length, 20);
  assert.equal(quotes.filter((q) => q.source === 'simulated').length, 5);

  const more = await getQuotes(['Y1.PA'], 'auto', 'EUR');
  assert.equal(more[0].source, 'simulated');
  assert.equal(fetchImpl.calls.filter((c) => c.url.includes('eodhd.com')).length, 1);
});

test('history uses Twelve Data for US (sorted oldest first) and skips EODHD for intraday ranges', async () => {
  const fetchImpl = fakeFetch({
    'api.twelvedata.com/time_series': () =>
      json({
        meta: { symbol: 'AAPL', currency: 'USD' },
        values: [
          { datetime: '2026-12-03', open: '3', high: '4', low: '2', close: '3.5', volume: '10' },
          { datetime: '2026-12-02', open: '2', high: '3', low: '1', close: '2.5', volume: '10' }
        ],
        status: 'ok'
      }),
    'eodhd.com/api/eod/': () =>
      json([
        { date: '2026-12-02', open: 2900, high: 2950, low: 2880, close: 2940, volume: 1 },
        { date: '2026-12-03', open: 2940, high: 3010, low: 2930, close: 3000, volume: 1 }
      ])
  });
  configureMarketData({ twelveDataKey: 'k', eodhdKey: 'k', fetchImpl });

  const us = await getHistory('AAPL', '1M', 'auto', 'USD');
  assert.equal(us.provider, 'twelvedata');
  assert.deepEqual(us.points.map((p) => p.close), [2.5, 3.5]);
  assert.equal(us.points[0].timestamp, Date.parse('2026-12-02T00:00:00Z'));

  const jp = await getHistory('7203.T', '1M', 'auto', 'USD');
  assert.equal(jp.provider, 'eodhd');
  assert.equal(jp.nativeCurrency, 'JPY');

  const jpIntraday = await getHistory('7203.T', '1D', 'auto', 'USD');
  assert.equal(jpIntraday.source, 'simulated'); // no EODHD intraday on free plan; fake Yahoo fails
  assert.equal(fetchImpl.calls.filter((c) => c.url.includes('eodhd.com')).length, 1);
});

test('FX falls back to default rates when no provider answers', async () => {
  configureMarketData({ fetchImpl: fakeFetch({}) });
  const fx = await getFxRates('auto', ['EUR', 'JPY']);
  assert.equal(fx.source, 'simulated');
  assert.ok(fx.rates.EUR > 0 && fx.rates.JPY > 100);
});
