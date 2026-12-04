// functions/api/[[route]].js
import {
  getQuotes,
  getHistory,
  searchTickers,
  normalizeSymbol,
  normalizeCurrency,
  getUsdToEurRate,
  configureMarketData,
  getProviderStatus
} from '../../lib/marketData.js';
import {
  createAuthStore,
  parseCookies,
  buildSessionCookie,
  buildClearSessionCookie,
  SESSION_COOKIE
} from '../../lib/auth.js';

function jsonResponse(status, payload, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders
    }
  });
}

async function readJsonBody(request) {
  try {
    const text = await request.text();
    return text ? JSON.parse(text) : {};
  } catch {
    const err = new Error('Invalid JSON payload');
    err.statusCode = 400;
    throw err;
  }
}

export async function onRequest(context) {
  const { request, env } = context;
  const method = request.method.toUpperCase();
  const url = new URL(request.url);
  const pathname = url.pathname;

  // Pasamos el binding de Cloudflare KV (env.STOCK_KV) a authStore
  const authStore = createAuthStore(env.STOCK_KV);

  // Claves de proveedores (secrets de Wrangler) y KV como caché compartida de mercado
  configureMarketData({
    twelveDataKey: env.TWELVEDATA_API_KEY,
    eodhdKey: env.EODHD_API_KEY,
    kv: env.STOCK_KV
  });

  try {
    const cookies = parseCookies(request.headers.get('Cookie') || '');
    const sessionToken = cookies[SESSION_COOKIE] || '';

    if (pathname === '/api/health') {
      return jsonResponse(200, { ok: true, timestamp: Date.now(), providers: getProviderStatus() });
    }

    // Rutas de Autenticación
    if (pathname === '/api/auth/me' && method === 'GET') {
      const user = await authStore.getSessionUser(sessionToken);
      return jsonResponse(200, { authenticated: Boolean(user), user });
    }

    if (pathname === '/api/auth/signup' && method === 'POST') {
      const body = await readJsonBody(request);
      const { user, token } = await authStore.signup({
        name: body.name,
        email: body.email,
        password: body.password,
        includeSample: body.includeSample !== false
      });
      return jsonResponse(201, { user }, { 'Set-Cookie': buildSessionCookie(token) });
    }

    if ((pathname === '/api/auth/login' || pathname === '/api/auth/signin') && method === 'POST') {
      const body = await readJsonBody(request);
      const { user, token } = await authStore.login({
        email: body.email,
        password: body.password
      });
      return jsonResponse(200, { user }, { 'Set-Cookie': buildSessionCookie(token) });
    }

    if (pathname === '/api/auth/logout' && method === 'POST') {
      await authStore.logout(sessionToken);
      return jsonResponse(200, { ok: true }, { 'Set-Cookie': buildClearSessionCookie() });
    }

    // Rutas de Portfolio
    if (pathname === '/api/portfolio') {
      const user = await authStore.getSessionUser(sessionToken);
      if (!user) {
        return jsonResponse(401, { error: 'Authentication required' });
      }
      if (method === 'GET') {
        const state = await authStore.getPortfolio(user.id);
        return jsonResponse(200, { state });
      }
      if (method === 'PUT') {
        const body = await readJsonBody(request);
        const state = await authStore.savePortfolio(user.id, body.state ?? body);
        return jsonResponse(200, { state });
      }
    }

    // Rutas de Mercado
    if (pathname === '/api/fx') {
      const mode = url.searchParams.get('mode') || 'auto';
      const fx = await getUsdToEurRate(mode);
      return jsonResponse(200, { from: 'USD', to: 'EUR', ...fx });
    }

    if (pathname === '/api/quotes') {
      const rawSymbols = url.searchParams.get('symbols') || 'AAPL,MSFT,NVDA,SPY';
      const mode = url.searchParams.get('mode') || 'auto';
      const currency = normalizeCurrency(url.searchParams.get('currency') || 'USD');
      const symbols = rawSymbols
        .split(',')
        .map(normalizeSymbol)
        .filter(Boolean)
        .slice(0, 40);

      if (symbols.length === 0) {
        return jsonResponse(400, { error: 'Provide at least one valid symbol' });
      }
      const [quotes, fx] = await Promise.all([
        getQuotes(symbols, mode, currency),
        getUsdToEurRate(mode)
      ]);
      return jsonResponse(200, {
        quotes,
        mode,
        currency,
        fxRate: fx.rate,
        fxSource: fx.source,
        timestamp: Date.now()
      });
    }

    if (pathname === '/api/history') {
      const symbol = normalizeSymbol(url.searchParams.get('symbol') || 'AAPL');
      const range = url.searchParams.get('range') || '1M';
      const mode = url.searchParams.get('mode') || 'auto';
      const currency = normalizeCurrency(url.searchParams.get('currency') || 'USD');
      if (!symbol) {
        return jsonResponse(400, { error: 'Invalid symbol' });
      }
      const history = await getHistory(symbol, range, mode, currency);
      return jsonResponse(200, history);
    }

    if (pathname === '/api/search') {
      const q = url.searchParams.get('q') || '';
      const results = searchTickers(q);
      return jsonResponse(200, { results });
    }

    return jsonResponse(404, { error: 'API route not found' });
  } catch (err) {
    const status = err?.statusCode || 500;
    return jsonResponse(status, { error: err?.message || 'Internal Server Error' });
  }
}