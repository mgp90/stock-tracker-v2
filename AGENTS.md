# AGENTS.md

Guidance for AI coding agents (and humans) working on **PulseFolio**, a stock portfolio and watchlist tracker. The frontend is vanilla HTML/CSS/JS. The backend runs on Cloudflare Workers, with data stored in Cloudflare KV.

## Quick facts

- **Language:** plain JavaScript, ES modules (`"type": "module"`). No TypeScript, bundler, framework or npm dependencies. Keep it that way unless asked.
- **Runtime targets:** Cloudflare Workers (production) and Node.js 20+ (tests and local server). Code in `lib/` and `public/js/store.js` must run in both, and `public/js/store.js` must also run in the browser.
- **Tests:** `npm test` (runs `node --test`, using the built-in `node:test` runner and `node:assert/strict`).
- **Deploy:** `npx wrangler deploy` (config in `wrangler.toml`). Local Workers dev: `npx wrangler dev`.
- **Docs and comments:** `readme.txt` and some code comments are in Spanish. Match the language of the surrounding text when you edit.

## Project layout

```text
worker.js                  Worker entry: /api/* goes to functions/api/[[route]].js, everything else to env.ASSETS (public/)
functions/api/[[route]].js API router for production (Workers Request/Response, KV from env.STOCK_KV)
server.js                  Node http server for local runs and tests; reimplements the same API routes and serves public/
lib/auth.js                Accounts, PBKDF2 password hashing (Web Crypto), sessions, per-user portfolios, all in one KV key
lib/marketData.js          Quotes, history, FX (USD→EUR), ticker search. Yahoo Finance with a simulated fallback
public/index.html          Single-page UI (loads /js/app.js?v=N)
public/js/app.js           UI controller: DOM wiring, fetch calls to /api/*, rendering
public/js/charts.js        SVG charts (InteractivePriceChart, sparklines, allocation donut) and money/percent formatters
public/js/store.js         Pure portfolio logic (sanitizeState, applyPositionAction, summaries, alerts, CSV), shared by browser and server
public/css/styles.css      All styles
test/app.test.js           Unit and integration tests
```

## API surface

Both `functions/api/[[route]].js` and `server.js` implement these routes:

| Route | Method | Notes |
|---|---|---|
| `/api/health` | any | `{ ok, timestamp }` |
| `/api/auth/me` | GET | `{ authenticated, user }` |
| `/api/auth/signup` | POST | `{ name, email, password, includeSample? }`, sets the session cookie |
| `/api/auth/login` (alias `/api/auth/signin`) | POST | `{ email, password }`, sets the session cookie |
| `/api/auth/logout` | POST | clears the session cookie |
| `/api/portfolio` | GET / PUT | needs a session; PUT body is `{ state }` or the raw state |
| `/api/quotes` | GET | `symbols` (comma-separated, max 40), `mode`, `currency` |
| `/api/history` | GET | `symbol`, `range` (e.g. `1W`, `1M`), `mode`, `currency` |
| `/api/fx` | GET | `mode` |
| `/api/search` | GET | `q` |

- `mode` is `auto` (try Yahoo, fall back to simulated data) or `simulated` (deterministic, no network). `currency` is `USD` or `EUR`.
- Errors are JSON `{ error }`. To return a specific HTTP status, throw an `Error` with `err.statusCode` set. The router turns it into the response.
- Responses send `Cache-Control: no-store`.

## Conventions and gotchas

1. **The routes exist twice.** Any change to an API route must be made in both `functions/api/[[route]].js` and `server.js`, or the local server and tests will drift from production. Keep request parsing, validation and response shapes the same in both.
2. **Keep shared code portable.** `lib/*.js` and `public/js/store.js` must not import `node:*` modules or use `Buffer`, `fs` or `process`. Use Web APIs: `crypto.subtle`, `crypto.getRandomValues`, `fetch`, `URL`. `lib/auth.js` imports from `public/js/store.js`, so that file must stay importable from the browser, Node and Workers.
3. **Storage model.** All users, sessions and portfolios are kept in one KV value (`pulsefolio_db`), which is read once per auth-store instance and written back whole by `persist()`. On first load it seeds a demo account (`demo@pulsefolio.app` / `demo1234`, used by the "demo login" button in `app.js`). Changing the schema means updating the load/normalize code in `ensureLoaded()`. Existing KV data must still load.
4. **Always run portfolio data through `sanitizeState()`** before storing it or returning it to the client.
5. **Auth.** The session cookie is `pulsefolio_session` and lasts 7 days. Passwords are hashed with PBKDF2 via Web Crypto, and `hashPassword` and `verifyPassword` are **async**. Never log or return `passwordHash` or session tokens. Return users through `toPublicUser()`.
6. **Market data.** `lib/marketData.js` caches results in module-level `Map`s, which in Workers last only as long as the isolate. Live fetches time out after 2.5 s and fall back to simulated data. Simulated data is seeded by symbol, so it is deterministic. Tests should use `mode=simulated` so they never hit the network. Native-EUR tickers (e.g. `SAP.DE`) must not be converted to EUR a second time.
7. **Frontend.** There is no build step: `public/` is served as-is. After changing JS or CSS that browsers may have cached, bump the `?v=N` query on the asset in `public/index.html`. Put logic in `store.js` (where it can be tested) rather than in `app.js` DOM code.
8. **Secrets and config.** `.dev.vars`, `.wrangler/` and `data/store.json` are gitignored. Don't commit secrets. The KV namespace id in `wrangler.toml` is not a secret, but don't change the `STOCK_KV` binding name.

## Known issues (as of this writing)

- **`npm test` has 2 failing tests** (`authStore hashes passwords…` and `server serves HTML…`). The tests were written for an older file-based auth store: they pass a file path to `createAuthStore()` and call `hashPassword` and `verifyPassword` synchronously. `createAuthStore()` now needs a KV binding. Fix this with an in-memory KV stub that has `get(key, 'json')` and `put(key, value)` methods, and await the hash functions.
- **`node server.js` auth routes throw** "Cloudflare KV binding (STOCK_KV) is not configured" because `createApp()` calls `createAuthStore()` without a KV binding. The market routes and static files still work. Use `npx wrangler dev` for full local testing, or pass in a KV stub.

## Before you finish a change

- Run `npm test`. No test you touched, and no test that was passing before, should fail.
- If you changed an API route, check that both implementations match (see convention 1).
- Add or update tests in `test/app.test.js` for any new logic in `lib/` or `store.js`.
- Keep the change small and dependency-free. Don't add frameworks, bundlers or packages unless asked.
