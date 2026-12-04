# AGENTS.md

Guidance for AI coding agents (and humans) working on **PulseFolio**, a stock portfolio and watchlist tracker. The frontend is vanilla HTML/CSS/JS. The backend runs on Cloudflare Workers, with data stored in Cloudflare KV.

## Quick facts

- **Language:** plain JavaScript, ES modules (`"type": "module"`). No TypeScript, bundler, framework or npm dependencies. Keep it that way unless asked.
- **Runtime targets:** Cloudflare Workers (production) and Node.js 20+ (tests and local server). Code in `lib/` and `public/js/store.js` must run in both, and `public/js/store.js` must also run in the browser.
- **Local run:** `npm start` (http://127.0.0.1:3000, `PORT` to override). Data goes to `data/store.json` (gitignored); delete it to reset to the demo account.
- **Tests:** `npm test` (runs `node --test`, using the built-in `node:test` runner and `node:assert/strict`).
- **Deploy:** `npx wrangler deploy` (config in `wrangler.toml`). Local Workers dev: `npx wrangler dev`.
- **Docs and comments:** `readme.txt` and some code comments are in Spanish. Match the language of the surrounding text when you edit.

## Project layout

```text
worker.js                  Worker entry: /api/* goes to functions/api/[[route]].js, everything else to env.ASSETS (public/)
functions/api/[[route]].js API router for production (Workers Request/Response, KV from env.STOCK_KV)
server.js                  Node http server for local runs and tests; reimplements the same API routes, serves public/,
                           and exports createFileKv() (a JSON-file stand-in for KV, default data/store.json)
lib/auth.js                Accounts, PBKDF2 password hashing (Web Crypto), sessions, per-user portfolios, all in one KV key
lib/marketData.js          Quotes, history, FX, ticker search: runs the provider chain, converts currencies, simulated fallback
lib/providers/symbols.js   Ticker parsing: region (US/JP/EU), native currency, Twelve Data / EODHD symbol mapping
lib/providers/twelvedata.js  Twelve Data adapter (US quotes/history, FX)
lib/providers/eodhd.js     EODHD adapter (Japan/Europe quotes, daily-or-longer history)
lib/providers/yahoo.js     Yahoo Finance chart adapter (unofficial; fallback for everything)
lib/providers/cache.js     Memory + KV cache and per-provider quota counters
public/index.html          Single-page UI (loads /js/app.js?v=N)
public/js/app.js           UI controller: DOM wiring, fetch calls to /api/*, rendering
public/js/charts.js        SVG charts (InteractivePriceChart, sparklines, allocation donut) and money/percent formatters
public/js/store.js         Pure portfolio logic (sanitizeState, applyPositionAction, summaries, alerts, CSV), shared by browser and server
public/css/styles.css      All styles
test/app.test.js           Unit and integration tests (store, auth, server routes, simulated market)
test/providers.test.js     Provider chain tests with a fake fetch (routing, fallbacks, quotas, caching)
```

## API surface

Both `functions/api/[[route]].js` and `server.js` implement these routes:

| Route | Method | Notes |
|---|---|---|
| `/api/health` | any | `{ ok, timestamp, providers }`: `providers` shows which API keys are configured |
| `/api/auth/me` | GET | `{ authenticated, user }` |
| `/api/auth/signup` | POST | `{ name, email, password, includeSample? }`, sets the session cookie |
| `/api/auth/login` (alias `/api/auth/signin`) | POST | `{ email, password }`, sets the session cookie |
| `/api/auth/logout` | POST | clears the session cookie |
| `/api/portfolio` | GET / PUT | needs a session; PUT body is `{ state }` or the raw state |
| `/api/quotes` | GET | `symbols` (comma-separated, max 40), `mode`, `currency` |
| `/api/history` | GET | `symbol`, `range` (e.g. `1W`, `1M`), `mode`, `currency` |
| `/api/fx` | GET | `mode` |
| `/api/search` | GET | `q` |

- `mode` is `auto` (live provider chain, see convention 6) or `simulated` (deterministic, no network). `currency` is the display currency, `USD` or `EUR`.
- Live quotes and histories carry `source: 'live'` and `provider` (`twelvedata`, `eodhd` or `yahoo`), plus `currency` (display) and `nativeCurrency` (listing currency).
- Errors are JSON `{ error }`. To return a specific HTTP status, throw an `Error` with `err.statusCode` set. The router turns it into the response.
- Responses send `Cache-Control: no-store`.

## Conventions and gotchas

1. **The routes exist twice.** Any change to an API route must be made in both `functions/api/[[route]].js` and `server.js`, or the local server and tests will drift from production. Keep request parsing, validation and response shapes the same in both.
2. **Keep shared code portable.** `lib/*.js` and `public/js/store.js` must not import `node:*` modules or use `Buffer`, `fs` or `process`. Use Web APIs: `crypto.subtle`, `crypto.getRandomValues`, `fetch`, `URL`. `lib/auth.js` imports from `public/js/store.js`, so that file must stay importable from the browser, Node and Workers.
3. **Storage model.** All users, sessions and portfolios are kept in one KV value (`pulsefolio_db`), which is read once per auth-store instance and written back whole by `persist()`. On first load it seeds a demo account (`demo@pulsefolio.app` / `demo1234`, used by the "demo login" button in `app.js`). Changing the schema means updating the load/normalize code in `ensureLoaded()`. Existing KV data must still load.
4. **Always run portfolio data through `sanitizeState()`** before storing it or returning it to the client.
5. **Auth.** The session cookie is `pulsefolio_session` and lasts 7 days. Passwords are hashed with PBKDF2 via Web Crypto, and `hashPassword` and `verifyPassword` are **async**. Never log or return `passwordHash` or session tokens. Return users through `toPublicUser()`.
   In tests, build the store with `createAuthStore(createFileKv(tempFile))` on a temp file, never the real `data/store.json`.
6. **Market data.** In `auto` mode each ticker goes through a provider chain, and any failure or exhausted quota moves it on to the next provider:
   - US tickers (no known exchange suffix, e.g. `AAPL`, `BRK.B`): Twelve Data, then Yahoo, then simulated.
   - Japan and Europe (`7203.T`, `SAP.DE`, `MC.PA`, `SHEL.L`, …; suffix map in `lib/providers/symbols.js`): EODHD, then Yahoo, then simulated. EODHD history is only used for `1M`/`3M`/`1Y`/`ALL`.
   - FX (units per 1 USD): Twelve Data, then Yahoo, then `DEFAULT_RATES_PER_USD`.
   Both providers are on **free plans**: Twelve Data allows 8 credits/min and 800/day (1 credit per symbol, US only), EODHD allows **20 calls/day** in total. Limits and cache TTLs are the constants at the top of the live-data section of `lib/marketData.js`. Never add a call that skips `cache.reserve()`.
   Responses are cached in memory and in KV (`mkt:` keys in `STOCK_KV`) so that isolates share them. Yahoo results stay in memory only, because the free Workers plan allows just 1,000 KV writes/day.
   Prices are stored in the listing's currency. London pence (`GBp`) are scaled to GBP, and conversion to the display currency happens last. A native EUR listing must not be converted a second time.
   Tests must not touch the network. Use `mode=simulated`, or `configureMarketData({ fetchImpl })` with a fake fetch, and call `resetMarketData()` afterwards (see `test/providers.test.js`).
7. **Frontend.** There is no build step: `public/` is served as-is. After changing JS or CSS that browsers may have cached, bump the `?v=N` query on the asset in `public/index.html`. Put logic in `store.js` (where it can be tested) rather than in `app.js` DOM code.
8. **Secrets and config.** The API keys are `TWELVEDATA_API_KEY` and `EODHD_API_KEY`. In production they are Wrangler secrets (`npx wrangler secret put TWELVEDATA_API_KEY`). Locally they go in `.dev.vars` (see `.dev.vars.example`), which both `wrangler dev` and `npm start` read. Without keys the app still works on Yahoo and simulated data. Twelve Data takes its key in the `Authorization: apikey …` header. EODHD only accepts it in the URL, so never log provider URLs. `.dev.vars`, `.wrangler/` and `data/store.json` are gitignored. Don't commit secrets. The KV namespace id in `wrangler.toml` is not a secret, but don't change the `STOCK_KV` binding name.
9. **Sandboxed or proxied environments.** Node's built-in `fetch` ignores `HTTPS_PROXY`. Where outbound traffic must go through a proxy (e.g. cloud agent sandboxes), run the server with `NODE_USE_ENV_PROXY=1`, or every live call will silently fall back to simulated data.

## Before you finish a change

- Run `npm test`. No test you touched, and no test that was passing before, should fail.
- If you changed an API route, check that both implementations match (see convention 1).
- Add or update tests for any new logic in `lib/` or `store.js`: `test/providers.test.js` for market providers, `test/app.test.js` for the rest.
- Keep the change small and dependency-free. Don't add frameworks, bundlers or packages unless asked.
