import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  normalizeSymbol,
  buildSimulatedQuote,
  buildSimulatedHistory,
  searchTickers,
  getQuotes,
  getHistory,
  getUsdToEurRate
} from '../lib/marketData.js';
import {
  createSampleState,
  applyPositionAction,
  computePortfolioSummary,
  evaluatePriceAlerts,
  exportHoldingsToCsv
} from '../public/js/store.js';
import { createAuthStore, hashPassword, verifyPassword } from '../lib/auth.js';
import { createApp, createFileKv } from '../server.js';

function invokeApp(app, reqUrl, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = new EventEmitter();
    req.url = reqUrl;
    req.method = method;
    const normalizedHeaders = { host: '127.0.0.1:3000' };
    for (const [k, v] of Object.entries(headers)) {
      normalizedHeaders[k.toLowerCase()] = v;
    }
    req.headers = normalizedHeaders;

    const timer = setTimeout(() => reject(new Error(`Timeout for ${reqUrl}`)), 3000);
    const chunks = [];
    const res = {
      statusCode: 200,
      headers: {},
      writeHead(code, hdrs = {}) {
        this.statusCode = code;
        this.headers = { ...this.headers, ...hdrs };
      },
      end(chunk) {
        clearTimeout(timer);
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: this.statusCode, headers: this.headers, body: text });
      }
    };

    app.emit('request', req, res);
    queueMicrotask(() => {
      if (body !== null) {
        const str = typeof body === 'string' ? body : JSON.stringify(body);
        req.emit('data', Buffer.from(str, 'utf8'));
      }
      req.emit('end');
    });
  });
}

test('marketData generates valid quotes, history, and search results', () => {
  assert.equal(normalizeSymbol(' aapl! '), 'AAPL');

  const q = buildSimulatedQuote('AAPL', 1_700_000_000_000);
  assert.equal(q.symbol, 'AAPL');
  assert.ok(q.price > 0);
  assert.ok(q.sparkline.length >= 4);

  const hist = buildSimulatedHistory('NVDA', '1M', 1_700_000_000_000);
  assert.equal(hist.symbol, 'NVDA');
  assert.equal(hist.points.length, 30);
  for (const pt of hist.points) {
    assert.ok(pt.high >= pt.low);
    assert.ok(pt.close > 0);
  }

  const results = searchTickers('NVDA');
  assert.ok(results.some((r) => r.symbol === 'NVDA'));

  const custom = searchTickers('MYSTK');
  assert.ok(custom.some((r) => r.symbol === 'MYSTK' && r.custom === true));
});

test('marketData converts USD quotes/history to EUR without double-converting native EUR stocks', async () => {
  const fx = await getUsdToEurRate('simulated');
  assert.ok(fx.rate > 0);
  const usdQuotes = await getQuotes(['AAPL', 'SAP.DE'], 'simulated', 'USD');
  const eurQuotes = await getQuotes(['AAPL', 'SAP.DE'], 'simulated', 'EUR');
  assert.equal(eurQuotes[0].currency, 'EUR');
  assert.ok(eurQuotes[0].price < usdQuotes[0].price);
  assert.equal(eurQuotes[1].nativeCurrency, 'EUR');
  assert.ok(eurQuotes[1].price < usdQuotes[1].price);

  const eurHist = await getHistory('AAPL', '1M', 'simulated', 'EUR');
  assert.equal(eurHist.currency, 'EUR');
  assert.equal(eurHist.points.length, 30);
});

test('store handles buy, sell, summary math, alerts, and CSV export', () => {
  let state = { holdings: [], watchlist: [], transactions: [], alerts: [], settings: {} };

  state = applyPositionAction(state, {
    symbol: 'AAPL',
    action: 'buy',
    shares: 10,
    price: 200,
    date: '2026-01-01',
    sector: 'Technology',
    notes: 'Lot 1'
  });
  state = applyPositionAction(state, {
    symbol: 'AAPL',
    action: 'buy',
    shares: 10,
    price: 220,
    date: '2026-01-02'
  });

  assert.equal(state.holdings.length, 1);
  assert.equal(state.holdings[0].shares, 20);
  assert.equal(state.holdings[0].avgCost, 210);
  assert.equal(state.transactions.length, 2);

  state = applyPositionAction(state, {
    symbol: 'AAPL',
    action: 'sell',
    shares: 5,
    price: 240,
    date: '2026-01-03'
  });
  assert.equal(state.holdings[0].shares, 15);

  assert.throws(() => {
    applyPositionAction(state, { symbol: 'AAPL', action: 'sell', shares: 100, price: 240 });
  }, /Cannot sell/);

  const quotesMap = new Map([
    ['AAPL', { symbol: 'AAPL', name: 'Apple Inc.', sector: 'Technology', price: 250, previousClose: 245, change: 5, changePercent: 2.04, sparkline: [240, 250] }]
  ]);

  const summary = computePortfolioSummary(state.holdings, quotesMap);
  assert.equal(summary.totalValue, 3750);
  assert.equal(summary.totalCost, 3150);
  assert.equal(summary.totalReturn, 600);
  assert.equal(summary.rows[0].weight, 100);

  const alertsRes = evaluatePriceAlerts(
    [{ id: '1', symbol: 'AAPL', condition: 'above', targetPrice: 248, triggered: false }],
    quotesMap
  );
  assert.equal(alertsRes.newlyTriggered.length, 1);
  assert.equal(alertsRes.nextAlerts[0].triggered, true);

  const csv = exportHoldingsToCsv(summary.rows);
  assert.ok(csv.includes('AAPL'));
  assert.ok(csv.includes('3750.00'));
});

test('authStore hashes passwords and isolates accounts and portfolios', async () => {
  const hash = await hashPassword('secret123');
  assert.ok(await verifyPassword('secret123', hash));
  assert.equal(await verifyPassword('wrongpass', hash), false);

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pulsefolio-auth-'));
  const dataFile = path.join(tempDir, 'store.json');
  try {
    const authStore = createAuthStore(createFileKv(dataFile));

    const demoLogin = await authStore.login({ email: 'demo@pulsefolio.app', password: 'demo1234' });
    assert.equal(demoLogin.user.email, 'demo@pulsefolio.app');

    const created = await authStore.signup({
      name: 'Taylor Swift',
      email: 'taylor@example.com',
      password: 'password123',
      includeSample: false
    });
    assert.equal(created.user.email, 'taylor@example.com');
    const taylorPortfolio = await authStore.getPortfolio(created.user.id);
    assert.equal(taylorPortfolio.holdings.length, 0);

    await assert.rejects(
      () => authStore.signup({ name: 'Dup', email: 'taylor@example.com', password: 'password123' }),
      /already exists/
    );

    await authStore.logout(created.token);
    assert.equal(await authStore.getSessionUser(created.token), null);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('server serves HTML, market APIs, and full signup/signin/portfolio/logout flow', async () => {
  const sample = createSampleState();
  assert.ok(sample.holdings.length >= 5);

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pulsefolio-srv-'));
  const dataFile = path.join(tempDir, 'store.json');
  const authStore = createAuthStore(createFileKv(dataFile));
  const app = createApp({ authStore });

  try {
    const healthRes = await invokeApp(app, '/api/health');
    assert.equal(healthRes.status, 200);
    assert.equal(JSON.parse(healthRes.body).ok, true);

    const htmlRes = await invokeApp(app, '/');
    assert.equal(htmlRes.status, 200);
    assert.ok(htmlRes.body.includes('PulseFolio'));
    assert.ok(htmlRes.body.includes('form-login'));
    assert.ok(htmlRes.body.includes('form-signup'));

    // Unauthenticated portfolio should return 401
    const unauthPortfolio = await invokeApp(app, '/api/portfolio');
    assert.equal(unauthPortfolio.status, 401);

    const unauthMe = await invokeApp(app, '/api/auth/me');
    assert.equal(unauthMe.status, 200);
    assert.equal(JSON.parse(unauthMe.body).authenticated, false);

    // Sign up a new account
    const signupRes = await invokeApp(app, '/api/auth/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { name: 'Jane Doe', email: 'jane@example.com', password: 'mypassword', includeSample: false }
    });
    assert.equal(signupRes.status, 201);
    const cookieHeader = signupRes.headers['Set-Cookie'].split(';')[0];
    assert.ok(cookieHeader.startsWith('pulsefolio_session='));

    // Authenticated /api/auth/me
    const meRes = await invokeApp(app, '/api/auth/me', { headers: { Cookie: cookieHeader } });
    assert.equal(meRes.status, 200);
    assert.equal(JSON.parse(meRes.body).user.email, 'jane@example.com');

    // Save & read portfolio for Jane
    const updatedPortfolio = {
      ...sample,
      holdings: [{ symbol: 'NVDA', shares: 5, avgCost: 120, date: '2026-12-01', sector: 'Technology', notes: 'AI' }]
    };
    const putRes = await invokeApp(app, '/api/portfolio', {
      method: 'PUT',
      headers: { Cookie: cookieHeader, 'Content-Type': 'application/json' },
      body: { state: updatedPortfolio }
    });
    assert.equal(putRes.status, 200);

    const getRes = await invokeApp(app, '/api/portfolio', { headers: { Cookie: cookieHeader } });
    assert.equal(getRes.status, 200);
    assert.equal(JSON.parse(getRes.body).state.holdings[0].symbol, 'NVDA');

    // Logout invalidates cookie session
    const logoutRes = await invokeApp(app, '/api/auth/logout', {
      method: 'POST',
      headers: { Cookie: cookieHeader }
    });
    assert.equal(logoutRes.status, 200);

    const afterLogoutMe = await invokeApp(app, '/api/auth/me', { headers: { Cookie: cookieHeader } });
    assert.equal(JSON.parse(afterLogoutMe.body).authenticated, false);

    // Sign in again with /api/auth/signin
    const signinRes = await invokeApp(app, '/api/auth/signin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { email: 'jane@example.com', password: 'mypassword' }
    });
    assert.equal(signinRes.status, 200);
    const newCookie = signinRes.headers['Set-Cookie'].split(';')[0];

    const persistedRes = await invokeApp(app, '/api/portfolio', { headers: { Cookie: newCookie } });
    assert.equal(JSON.parse(persistedRes.body).state.holdings.length, 1);
    assert.equal(JSON.parse(persistedRes.body).state.holdings[0].symbol, 'NVDA');

    // Market endpoints (USD & EUR feeds + FX)
    const fxRes = await invokeApp(app, '/api/fx?mode=simulated');
    assert.equal(fxRes.status, 200);
    const fxData = JSON.parse(fxRes.body);
    assert.equal(fxData.from, 'USD');
    assert.equal(fxData.to, 'EUR');
    assert.ok(fxData.rate > 0.5 && fxData.rate < 1.5);

    const quotesRes = await invokeApp(app, '/api/quotes?symbols=AAPL,MSFT&mode=simulated');
    assert.equal(quotesRes.status, 200);
    assert.equal(JSON.parse(quotesRes.body).quotes.length, 2);

    const eurQuotesRes = await invokeApp(app, '/api/quotes?symbols=AAPL,SAP.DE&mode=simulated&currency=EUR');
    assert.equal(eurQuotesRes.status, 200);
    const eurQuotesPayload = JSON.parse(eurQuotesRes.body);
    assert.equal(eurQuotesPayload.currency, 'EUR');
    assert.equal(eurQuotesPayload.quotes[0].currency, 'EUR');
    assert.equal(eurQuotesPayload.quotes[0].nativeCurrency, 'USD');
    assert.equal(eurQuotesPayload.quotes[1].currency, 'EUR');
    assert.equal(eurQuotesPayload.quotes[1].nativeCurrency, 'EUR');

    const eurHistRes = await invokeApp(app, '/api/history?symbol=AAPL&range=1W&mode=simulated&currency=EUR');
    assert.equal(eurHistRes.status, 200);
    const eurHistData = JSON.parse(eurHistRes.body);
    assert.equal(eurHistData.currency, 'EUR');

    const histRes = await invokeApp(app, '/api/history?symbol=SPY&range=1W&mode=simulated');
    assert.equal(histRes.status, 200);
    assert.equal(JSON.parse(histRes.body).symbol, 'SPY');

    const traversalRes = await invokeApp(app, '/%2e%2e/package.json');
    assert.ok(traversalRes.status === 403 || traversalRes.status === 404);
    assert.ok(!traversalRes.body.includes('stock-tracker'));
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});
