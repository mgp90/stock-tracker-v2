// Archivo para realizar pruebas en local

import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getQuotes,
  getHistory,
  searchTickers,
  normalizeSymbol,
  normalizeCurrency,
  getUsdToEurRate,
  configureMarketData,
  getProviderStatus
} from './lib/marketData.js';
import {
  createAuthStore,
  parseCookies,
  buildSessionCookie,
  buildClearSessionCookie,
  SESSION_COOKIE
} from './lib/auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const DEFAULT_DATA_FILE = path.join(__dirname, 'data', 'store.json');

// KV mínimo respaldado por un archivo JSON, para ejecutar en local sin Cloudflare.
// Implementa la parte de la API de Workers KV que usa lib/auth.js: get(key, 'json') y put(key, value).
export function createFileKv(filePath = DEFAULT_DATA_FILE) {
  async function readAll() {
    try {
      return JSON.parse(await fs.readFile(filePath, 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return {};
      throw err;
    }
  }
  return {
    async get(key, type) {
      const all = await readAll();
      if (!(key in all)) return null;
      return type === 'json' ? JSON.parse(all[key]) : all[key];
    },
    async put(key, value) {
      const all = await readAll();
      all[key] = String(value);
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(all), 'utf8');
      await fs.rename(tmp, filePath);
    }
  };
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 1_048_576) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      size += buf.length;
      if (size > maxBytes) {
        const err = new Error('Request payload too large');
        err.statusCode = 413;
        reject(err);
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (!chunks.length) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        const err = new Error('Invalid JSON payload');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

async function serveStatic(reqPath, res) {
  let decodedPath = reqPath;
  try {
    decodedPath = decodeURIComponent(reqPath);
  } catch {
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }
  const safePath = decodedPath === '/' ? '/index.html' : decodedPath;
  const resolved = path.resolve(PUBLIC_DIR, `.${safePath}`);
  if (!resolved.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  try {
    const stat = await fs.stat(resolved);
    if (stat.isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const content = await fs.readFile(resolved);
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache'
    });
    res.end(content);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  }
}

export function createApp({ authStore = createAuthStore(createFileKv()) } = {}) {
  return http.createServer(async (req, res) => {
    const method = (req.method || 'GET').toUpperCase();
    const bodyPromise =
      method === 'POST' || method === 'PUT' || method === 'PATCH'
        ? readJsonBody(req)
        : null;
    if (bodyPromise) {
      // Prevent unhandled rejection if route returns early (e.g. 401)
      bodyPromise.catch(() => {});
    }

    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = url.pathname;
      const cookies = parseCookies(req.headers.cookie || '');
      const sessionToken = cookies[SESSION_COOKIE] || '';

      if (pathname === '/api/health') {
        sendJson(res, 200, { ok: true, timestamp: Date.now(), providers: getProviderStatus() });
        return;
      }

      // Auth routes
      if (pathname === '/api/auth/me' && method === 'GET') {
        const user = await authStore.getSessionUser(sessionToken);
        sendJson(res, 200, { authenticated: Boolean(user), user });
        return;
      }

      if (pathname === '/api/auth/signup' && method === 'POST') {
        const body = await bodyPromise;
        const { user, token } = await authStore.signup({
          name: body.name,
          email: body.email,
          password: body.password,
          includeSample: body.includeSample !== false
        });
        sendJson(res, 201, { user }, { 'Set-Cookie': buildSessionCookie(token) });
        return;
      }

      if ((pathname === '/api/auth/login' || pathname === '/api/auth/signin') && method === 'POST') {
        const body = await bodyPromise;
        const { user, token } = await authStore.login({
          email: body.email,
          password: body.password
        });
        sendJson(res, 200, { user }, { 'Set-Cookie': buildSessionCookie(token) });
        return;
      }

      if (pathname === '/api/auth/logout' && method === 'POST') {
        await authStore.logout(sessionToken);
        sendJson(res, 200, { ok: true }, { 'Set-Cookie': buildClearSessionCookie() });
        return;
      }

      // Per-user portfolio routes
      if (pathname === '/api/portfolio') {
        const user = await authStore.getSessionUser(sessionToken);
        if (!user) {
          sendJson(res, 401, { error: 'Authentication required' });
          return;
        }
        if (method === 'GET') {
          const state = await authStore.getPortfolio(user.id);
          sendJson(res, 200, { state });
          return;
        }
        if (method === 'PUT') {
          const body = await bodyPromise;
          const state = await authStore.savePortfolio(user.id, body.state ?? body);
          sendJson(res, 200, { state });
          return;
        }
      }

      if (pathname === '/api/fx') {
        const mode = url.searchParams.get('mode') || 'auto';
        const fx = await getUsdToEurRate(mode);
        sendJson(res, 200, { from: 'USD', to: 'EUR', ...fx });
        return;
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
          sendJson(res, 400, { error: 'Provide at least one valid symbol' });
          return;
        }
        const [quotes, fx] = await Promise.all([
          getQuotes(symbols, mode, currency),
          getUsdToEurRate(mode)
        ]);
        sendJson(res, 200, {
          quotes,
          mode,
          currency,
          fxRate: fx.rate,
          fxSource: fx.source,
          timestamp: Date.now()
        });
        return;
      }

      if (pathname === '/api/history') {
        const symbol = normalizeSymbol(url.searchParams.get('symbol') || 'AAPL');
        const range = url.searchParams.get('range') || '1M';
        const mode = url.searchParams.get('mode') || 'auto';
        const currency = normalizeCurrency(url.searchParams.get('currency') || 'USD');
        if (!symbol) {
          sendJson(res, 400, { error: 'Invalid symbol' });
          return;
        }
        const history = await getHistory(symbol, range, mode, currency);
        sendJson(res, 200, history);
        return;
      }

      if (pathname === '/api/search') {
        const q = url.searchParams.get('q') || '';
        const results = searchTickers(q);
        sendJson(res, 200, { results });
        return;
      }

      await serveStatic(pathname, res);
    } catch (err) {
      const status = err?.statusCode || 500;
      sendJson(res, status, { error: err?.message || 'Internal Server Error' });
    }
  });
}

export function startServer(port = Number(process.env.PORT) || 3000, options = {}) {
  const server = createApp(options);
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      resolve(server);
    });
  });
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

// Lee .dev.vars (el mismo archivo que usa `wrangler dev`) sin sobrescribir variables ya definidas.
async function loadDevVars(filePath = path.join(__dirname, '.dev.vars')) {
  let text;
  try {
    text = await fs.readFile(filePath, 'utf8');
  } catch {
    return;
  }
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match || process.env[match[1]] !== undefined) continue;
    process.env[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
  }
}

if (isEntrypoint) {
  await loadDevVars();
  configureMarketData({
    twelveDataKey: process.env.TWELVEDATA_API_KEY,
    eodhdKey: process.env.EODHD_API_KEY
  });
  const port = Number(process.env.PORT) || 3000;
  startServer(port).then(() => {
    console.log(`Stock Tracker running at http://127.0.0.1:${port}`);
  });
}
