import {
  normalizeTicker,
  createSampleState,
  loadState,
  saveState,
  sanitizeState,
  applyPositionAction,
  computePortfolioSummary,
  evaluatePriceAlerts,
  exportHoldingsToCsv
} from './store.js';
import {
  InteractivePriceChart,
  createSparklineSvg,
  renderAllocationDonut,
  getCurrencySymbol,
  formatMoney,
  formatSignedMoney,
  formatPercent
} from './charts.js';

let currentUser = null;
let state = createSampleState();
const quotesMap = new Map();
let currentFxRate = 0.9245;

const PROVIDER_LABELS = { twelvedata: 'Twelve Data', eodhd: 'EODHD', yahoo: 'Yahoo Finance' };

function providerLabel(provider) {
  return PROVIDER_LABELS[provider] || 'Live feed';
}

function getActiveCurrency() {
  return state?.settings?.currency === 'EUR' ? 'EUR' : 'USD';
}

function getBaseMultiplier() {
  return getActiveCurrency() === 'EUR' ? currentFxRate : 1;
}

function fmt(val) {
  return formatMoney(val, getActiveCurrency());
}

function fmtSigned(val) {
  return formatSignedMoney(val, getActiveCurrency());
}

let selectedSymbol = state.holdings[0]?.symbol || state.watchlist[0] || 'AAPL';
let chartMode = 'stock'; // 'stock' | 'portfolio'
let chartType = 'area'; // 'area' | 'candles'
let chartRange = '1M';
let allocMode = 'holding'; // 'holding' | 'sector'
let activePanel = 'holdings';
let sortKey = 'marketValue';
let sortDir = 'desc';
let refreshTimer = null;
let searchDebounce = null;
let chartAbort = null;
let quotesInFlight = false;

const $ = (id) => document.getElementById(id);
const priceChart = new InteractivePriceChart($('main-chart'), $('chart-tooltip'));

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function persistState() {
  if (!currentUser) return;
  saveState(state, currentUser.id);
  fetch('/api/portfolio', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    keepalive: true,
    body: JSON.stringify({ state })
  }).catch(() => {});
}

function getInitials(name = '') {
  const parts = String(name).trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'U';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function showAuthView(mode = 'login') {
  currentUser = null;
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
  quotesMap.clear();
  $('app-shell').classList.add('hidden');
  $('auth-view').classList.remove('hidden');
  switchAuthTab(mode);
  $('login-email').focus();
}

function switchAuthTab(mode) {
  const isLogin = mode !== 'signup';
  $('auth-tab-login').classList.toggle('active', isLogin);
  $('auth-tab-login').setAttribute('aria-selected', String(isLogin));
  $('auth-tab-signup').classList.toggle('active', !isLogin);
  $('auth-tab-signup').setAttribute('aria-selected', String(!isLogin));
  $('form-login').classList.toggle('hidden', !isLogin);
  $('form-signup').classList.toggle('hidden', isLogin);
  $('login-error').classList.add('hidden');
  $('signup-error').classList.add('hidden');
}

async function enterAppForUser(user) {
  currentUser = user;
  $('user-name').textContent = user.name || user.email;
  $('user-avatar').textContent = getInitials(user.name || user.email);
  $('user-account-pill').title = user.email;

  try {
    const res = await fetch('/api/portfolio');
    if (res.ok) {
      const data = await res.json();
      state = sanitizeState(data.state);
      saveState(state, user.id);
    } else {
      state = loadState(user.id);
    }
  } catch {
    state = loadState(user.id);
  }

  selectedSymbol = state.holdings[0]?.symbol || state.watchlist[0] || 'AAPL';
  $('auth-view').classList.add('hidden');
  $('app-shell').classList.remove('hidden');
  applyThemeAndPrivacy();
  renderDashboard();
  syncAll();
  resetAutoRefreshTimer();
}

function showToast(message, variant = '') {
  const region = $('toast-region');
  const el = document.createElement('div');
  el.className = `toast ${variant}`.trim();
  el.textContent = message;
  region.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 4500);
}

function applyThemeAndPrivacy() {
  document.documentElement.setAttribute('data-theme', state.settings.theme || 'dark');
  document.body.classList.toggle('privacy-masked', Boolean(state.settings.privacyMasked));
  $('btn-privacy').setAttribute('aria-pressed', String(Boolean(state.settings.privacyMasked)));
  $('feed-mode-select').value = state.settings.feedMode || 'auto';
  $('currency-select').value = getActiveCurrency();
  $('btn-auto-refresh').classList.toggle('active', Boolean(state.settings.autoRefresh));
  $('btn-auto-refresh').setAttribute('aria-pressed', String(Boolean(state.settings.autoRefresh)));
  const sym = getCurrencySymbol(getActiveCurrency());
  $('pos-price-label').textContent = `Price / Avg Cost (${sym})`;
  $('alert-target-label').textContent = `Target Price (${sym})`;
  priceChart.draw();
}

function getAllTrackedSymbols() {
  const set = new Set([selectedSymbol]);
  for (const h of state.holdings) set.add(h.symbol);
  for (const w of state.watchlist) set.add(w);
  for (const a of state.alerts) set.add(a.symbol);
  return [...set].filter(Boolean);
}

async function fetchQuotes() {
  if (quotesInFlight) return;
  const symbols = getAllTrackedSymbols();
  if (!symbols.length) return;
  quotesInFlight = true;
  try {
    const mode = state.settings.feedMode || 'auto';
    const currency = getActiveCurrency();
    const res = await fetch(`/api/quotes?symbols=${encodeURIComponent(symbols.join(','))}&mode=${encodeURIComponent(mode)}&currency=${encodeURIComponent(currency)}`);
    if (!res.ok) throw new Error('Failed to load quotes');
    const data = await res.json();
    if (typeof data.fxRate === 'number' && data.fxRate > 0) {
      currentFxRate = data.fxRate;
    }
    let anyLive = false;
    const providers = new Set();
    for (const q of data.quotes || []) {
      quotesMap.set(q.symbol, q);
      if (q.source === 'live') {
        anyLive = true;
        providers.add(providerLabel(q.provider));
      }
    }

    const dot = $('feed-dot');
    dot.classList.toggle('sim', !anyLive);
    const fxNote = currency === 'EUR' ? ` · 1 USD = ${currentFxRate.toFixed(4)} EUR (${data.fxSource === 'live' ? 'Live FX' : 'Sim FX'})` : '';
    $('last-updated-text').textContent = `Updated ${new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit' })} · ${anyLive ? `Live: ${[...providers].join(' + ')}` : 'Simulated Live Feed'}${fxNote}`;

    const { nextAlerts, newlyTriggered } = evaluatePriceAlerts(state.alerts, quotesMap, getBaseMultiplier());
    if (newlyTriggered.length > 0) {
      state.alerts = nextAlerts;
      persistState();
      for (const al of newlyTriggered) {
        const hitPrice = al.triggeredDisplayPrice ?? (al.triggeredPrice * getBaseMultiplier());
        const targetDisp = al.targetPrice * getBaseMultiplier();
        showToast(`Price Alert: ${al.symbol} hit ${fmt(hitPrice)} (${al.condition} ${fmt(targetDisp)})`, 'up');
      }
    }
  } finally {
    quotesInFlight = false;
  }
}

async function fetchAndRenderChart() {
  if (chartAbort) {
    chartAbort.abort();
  }
  chartAbort = new AbortController();
  const { signal } = chartAbort;

  const mode = state.settings.feedMode || 'auto';
  const currency = getActiveCurrency();
  const mult = getBaseMultiplier();
  const masked = Boolean(state.settings.privacyMasked);

  if (chartMode === 'portfolio') {
    $('chart-type-group').classList.add('hidden');
    if (!state.holdings.length) {
      priceChart.setData({ points: [], range: chartRange, chartType: 'area', masked, currency });
      $('chart-symbol').textContent = 'PORTFOLIO';
      $('chart-name').textContent = 'Total Portfolio Value';
      $('chart-price').textContent = fmt(0);
      $('chart-change').textContent = 'Add a stock to view history';
      $('chart-change').className = 'asset-change';
      $('chart-meta-stats').textContent = '';
      return;
    }

    const histories = await Promise.all(
      state.holdings.map((h) =>
        fetch(`/api/history?symbol=${encodeURIComponent(h.symbol)}&range=${encodeURIComponent(chartRange)}&mode=${encodeURIComponent(mode)}&currency=${encodeURIComponent(currency)}`, { signal })
          .then((r) => r.json())
          .then((hist) => ({ holding: h, hist }))
      )
    );

    const minLen = Math.min(...histories.map((item) => item.hist.points?.length || 0));
    const aggPoints = [];
    for (let i = 0; i < minLen; i += 1) {
      let sum = 0;
      const ts = histories[0].hist.points[i].timestamp;
      for (const item of histories) {
        sum += item.holding.shares * item.hist.points[i].close;
      }
      aggPoints.push({ timestamp: ts, close: Math.round(sum * 100) / 100 });
    }

    const summary = computePortfolioSummary(state.holdings, quotesMap, mult);
    if (aggPoints.length) {
      aggPoints[aggPoints.length - 1].close = Math.round(summary.totalValue * 100) / 100;
    }

    const first = aggPoints[0]?.close ?? summary.totalValue;
    const diff = summary.totalValue - first;
    const pct = first ? (diff / first) * 100 : 0;

    $('chart-symbol').textContent = 'PORTFOLIO';
    $('chart-name').textContent = `Aggregate Market Value (${currency})`;
    const liveProviders = [...new Set(histories.filter((h) => h.hist.source === 'live').map((h) => providerLabel(h.hist.provider)))];
    $('chart-source-badge').textContent = liveProviders.length ? `Live · ${liveProviders.join(' + ')}` : 'Simulated';
    $('chart-source-badge').className = `pill ${histories.some((h) => h.hist.source === 'live') ? 'pill-live' : 'pill-muted'}`;
    $('chart-price').textContent = masked ? '•••••' : fmt(summary.totalValue);
    $('chart-change').textContent = `${masked ? '••••' : fmtSigned(diff)} (${formatPercent(pct)})`;
    $('chart-change').className = `asset-change ${diff >= 0 ? 'up' : 'down'}`;
    $('chart-meta-stats').textContent = masked ? '' : `Cost Basis: ${fmt(summary.totalCost)} (dashed)`;

    priceChart.setData({
      points: aggPoints,
      range: chartRange,
      chartType: 'area',
      costLine: summary.totalCost,
      masked,
      currency
    });
    return;
  }

  $('chart-type-group').classList.remove('hidden');
  const res = await fetch(`/api/history?symbol=${encodeURIComponent(selectedSymbol)}&range=${encodeURIComponent(chartRange)}&mode=${encodeURIComponent(mode)}&currency=${encodeURIComponent(currency)}`, { signal });
  const hist = await res.json();
  const quote = quotesMap.get(selectedSymbol);
  const pts = hist.points || [];
  const currentPrice = quote?.price ?? pts[pts.length - 1]?.close ?? 0;
  const basePrice = chartRange === '1D' && quote?.previousClose ? quote.previousClose : pts[0]?.close ?? currentPrice;
  const diff = currentPrice - basePrice;
  const pct = basePrice ? (diff / basePrice) * 100 : 0;

  $('chart-symbol').textContent = selectedSymbol;
  $('chart-name').textContent = quote?.name || hist.name || selectedSymbol;
  const isLive = hist.source === 'live';
  $('chart-source-badge').textContent = isLive ? `Live · ${providerLabel(hist.provider)}` : 'Simulated';
  $('chart-source-badge').className = `pill ${isLive ? 'pill-live' : 'pill-muted'}`;
  $('chart-price').textContent = fmt(currentPrice);
  $('chart-change').textContent = `${fmtSigned(diff)} (${formatPercent(pct)})`;
  $('chart-change').className = `asset-change ${diff >= 0 ? 'up' : 'down'}`;

  if (quote) {
    $('chart-meta-stats').textContent = `H ${fmt(quote.dayHigh)} · L ${fmt(quote.dayLow)} · Vol ${Number(quote.volume || 0).toLocaleString('en-US')}`;
  } else {
    $('chart-meta-stats').textContent = '';
  }

  const isWatching = state.watchlist.includes(selectedSymbol);
  $('btn-chart-watch').textContent = isWatching ? 'Watching ✓' : 'Watch';

  priceChart.setData({
    points: pts,
    range: chartRange,
    chartType,
    costLine: null,
    masked: false,
    currency
  });
}

function renderDashboard() {
  const mult = getBaseMultiplier();
  const summary = computePortfolioSummary(state.holdings, quotesMap, mult);

  // KPI cards
  $('kpi-total-value').textContent = fmt(summary.totalValue);
  $('kpi-cost-basis').textContent = `Cost basis: ${fmt(summary.totalCost)}`;

  const retEl = $('kpi-total-return');
  retEl.textContent = fmtSigned(summary.totalReturn);
  retEl.className = `kpi-value sensitive ${summary.totalReturn >= 0 ? 'up' : 'down'}`;
  const retPctEl = $('kpi-total-return-pct');
  retPctEl.textContent = formatPercent(summary.totalReturnPercent);
  retPctEl.className = `kpi-sub ${summary.totalReturn >= 0 ? 'up' : 'down'}`;

  const dayEl = $('kpi-day-change');
  dayEl.textContent = fmtSigned(summary.totalDayChange);
  dayEl.className = `kpi-value sensitive ${summary.totalDayChange >= 0 ? 'up' : 'down'}`;
  const dayPctEl = $('kpi-day-change-pct');
  dayPctEl.textContent = formatPercent(summary.totalDayChangePercent);
  dayPctEl.className = `kpi-sub ${summary.totalDayChange >= 0 ? 'up' : 'down'}`;

  $('kpi-holdings-count').textContent = `${summary.rows.length} ${summary.rows.length === 1 ? 'position' : 'positions'}`;
  if (summary.topMover) {
    const m = summary.topMover;
    $('kpi-top-mover').innerHTML = `Top mover: <strong>${escapeHtml(m.symbol)}</strong> <span class="${m.changePercent >= 0 ? 'up' : 'down'}">${formatPercent(m.changePercent)}</span>`;
  } else {
    $('kpi-top-mover').textContent = 'Add stocks to track movers';
  }

  // Badges
  $('badge-holdings').textContent = String(summary.rows.length);
  $('badge-transactions').textContent = String(state.transactions.length);
  $('badge-alerts').textContent = String(state.alerts.length);
  $('watchlist-count').textContent = String(state.watchlist.length);

  // Sector filter options
  const sectorSelect = $('sector-filter-select');
  const prevSector = sectorSelect.value;
  const sectors = [...new Set(summary.rows.map((r) => r.sector).filter(Boolean))].sort();
  sectorSelect.innerHTML = `<option value="ALL">All Sectors</option>${sectors.map((s) => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join('')}`;
  if (sectors.includes(prevSector) || prevSector === 'ALL') {
    sectorSelect.value = prevSector;
  }

  renderHoldingsTable(summary.rows);
  renderTransactionsTable();
  renderAlertsList();
  renderAllocation(summary);
  renderWatchlist();
}

function renderHoldingsTable(rows) {
  const filterText = $('holdings-filter-input').value.trim().toUpperCase();
  const sectorFilter = $('sector-filter-select').value;

  const filtered = rows.filter((r) => {
    const matchesText = !filterText || r.symbol.includes(filterText) || r.name.toUpperCase().includes(filterText);
    const matchesSector = sectorFilter === 'ALL' || r.sector === sectorFilter;
    return matchesText && matchesSector;
  });

  filtered.sort((a, b) => {
    const av = a[sortKey];
    const bv = b[sortKey];
    if (typeof av === 'string') {
      return sortDir === 'asc' ? av.localeCompare(bv) : bv.localeCompare(av);
    }
    return sortDir === 'asc' ? av - bv : bv - av;
  });

  const tbody = $('holdings-tbody');
  const emptyEl = $('holdings-empty');

  if (!filtered.length) {
    tbody.innerHTML = '';
    emptyEl.classList.remove('hidden');
    return;
  }
  emptyEl.classList.add('hidden');

  tbody.innerHTML = filtered
    .map((r) => {
      const dayCls = r.changePercent >= 0 ? 'up' : 'down';
      const retCls = r.totalReturn >= 0 ? 'up' : 'down';
      const selectedCls = r.symbol === selectedSymbol && chartMode === 'stock' ? 'selected-row' : '';
      return `
        <tr class="${selectedCls}" data-symbol="${escapeHtml(r.symbol)}">
          <td>
            <div class="stock-cell">
              <span class="stock-cell-sym">${escapeHtml(r.symbol)}</span>
              <span class="stock-cell-name">${escapeHtml(r.name)}</span>
            </div>
          </td>
          <td class="num">${Number(r.shares.toFixed(4))}</td>
          <td class="num">${fmt(r.price)}</td>
          <td class="num ${dayCls}">${formatPercent(r.changePercent)}</td>
          <td class="center">${createSparklineSvg(r.sparkline, r.changePercent >= 0)}</td>
          <td class="num sensitive">${fmt(r.marketValue)}</td>
          <td class="num">
            <div class="return-stack ${retCls}">
              <span class="sensitive">${fmtSigned(r.totalReturn)}</span>
              <span>${formatPercent(r.totalReturnPercent)}</span>
            </div>
          </td>
          <td class="num">${r.weight.toFixed(1)}%</td>
          <td class="num">
            <div class="row-actions">
              <button type="button" class="btn btn-ghost btn-xs" data-row-action="edit" data-symbol="${escapeHtml(r.symbol)}" title="Edit or trade ${escapeHtml(r.symbol)}">Edit</button>
              <button type="button" class="btn btn-ghost btn-xs" data-row-action="sell" data-symbol="${escapeHtml(r.symbol)}" title="Sell ${escapeHtml(r.symbol)}">Sell</button>
              <button type="button" class="btn btn-ghost btn-xs" data-row-action="remove" data-symbol="${escapeHtml(r.symbol)}" title="Remove ${escapeHtml(r.symbol)}" aria-label="Remove ${escapeHtml(r.symbol)}">&times;</button>
            </div>
          </td>
        </tr>
      `;
    })
    .join('');
}

function renderTransactionsTable() {
  const tbody = $('transactions-tbody');
  const emptyEl = $('transactions-empty');
  if (!state.transactions.length) {
    tbody.innerHTML = '';
    emptyEl.classList.remove('hidden');
    return;
  }
  emptyEl.classList.add('hidden');
  const mult = getBaseMultiplier();
  tbody.innerHTML = state.transactions
    .slice(0, 60)
    .map((tx) => {
      const cls = tx.type === 'BUY' ? 'up' : tx.type === 'SELL' ? 'down' : '';
      const dispPrice = tx.price * mult;
      return `
        <tr>
          <td>${escapeHtml(tx.date)}</td>
          <td><span class="pill pill-muted ${cls}">${escapeHtml(tx.type)}</span></td>
          <td><strong>${escapeHtml(tx.symbol)}</strong></td>
          <td class="num">${Number(tx.shares)}</td>
          <td class="num">${fmt(dispPrice)}</td>
          <td class="num sensitive">${fmt(tx.shares * dispPrice)}</td>
          <td class="muted-text">${escapeHtml(tx.notes || '—')}</td>
        </tr>
      `;
    })
    .join('');
}

function renderAlertsList() {
  const list = $('alerts-list');
  const emptyEl = $('alerts-empty');
  if (!state.alerts.length) {
    list.innerHTML = '';
    emptyEl.classList.remove('hidden');
    return;
  }
  emptyEl.classList.add('hidden');
  const mult = getBaseMultiplier();
  list.innerHTML = state.alerts
    .map((al) => {
      const q = quotesMap.get(al.symbol);
      const currStr = q ? `Current: ${fmt(q.price)}` : '';
      const targetDisp = al.targetPrice * mult;
      const trigDisp = (al.triggeredPrice ?? al.targetPrice) * mult;
      const statusBadge = al.triggered
        ? `<span class="pill pill-live">Triggered @ ${fmt(trigDisp)}</span>`
        : `<span class="pill pill-muted">Watching</span>`;
      return `
        <div class="alert-row ${al.triggered ? 'triggered' : ''}">
          <div>
            <strong>${escapeHtml(al.symbol)}</strong>
            <span>${al.condition === 'above' ? 'rises above' : 'drops below'} ${fmt(targetDisp)}</span>
            <span class="muted-text">${currStr}</span>
          </div>
          <div class="row-actions">
            ${statusBadge}
            <button type="button" class="btn btn-ghost btn-xs" data-delete-alert="${escapeHtml(al.id)}" aria-label="Delete alert">&times;</button>
          </div>
        </div>
      `;
    })
    .join('');
}

function renderAllocation(summary) {
  let slices = [];
  if (allocMode === 'sector') {
    const bySector = new Map();
    for (const r of summary.rows) {
      bySector.set(r.sector, (bySector.get(r.sector) || 0) + r.marketValue);
    }
    slices = [...bySector.entries()]
      .map(([label, value]) => ({ label, value }))
      .sort((a, b) => b.value - a.value);
  } else {
    const sorted = [...summary.rows].sort((a, b) => b.marketValue - a.marketValue);
    const top = sorted.slice(0, 6).map((r) => ({ label: r.symbol, value: r.marketValue }));
    const rest = sorted.slice(6).reduce((s, r) => s + r.marketValue, 0);
    slices = rest > 0 ? [...top, { label: 'Other', value: rest }] : top;
  }

  renderAllocationDonut({
    container: $('allocation-donut'),
    legendEl: $('allocation-legend'),
    slices,
    centerLabel: allocMode === 'sector' ? 'Sectors' : 'Portfolio',
    centerValue: fmt(summary.totalValue),
    masked: Boolean(state.settings.privacyMasked)
  });
}

function renderWatchlist() {
  const list = $('watchlist-items');
  if (!state.watchlist.length) {
    list.innerHTML = '<li class="empty-state">Watchlist is empty.</li>';
    return;
  }
  list.innerHTML = state.watchlist
    .map((sym) => {
      const q = quotesMap.get(sym);
      const price = q ? fmt(q.price) : '—';
      const pct = q ? formatPercent(q.changePercent) : '—';
      const isUp = q ? q.changePercent >= 0 : true;
      const spark = q ? createSparklineSvg(q.sparkline, isUp) : '';
      return `
        <li class="watch-item" data-watch-symbol="${escapeHtml(sym)}">
          <div class="watch-left">
            <span class="watch-sym">${escapeHtml(sym)}</span>
            <span class="watch-name">${escapeHtml(q?.name || sym)}</span>
          </div>
          <div class="watch-mid">
            ${spark}
            <div class="watch-price-col">
              <div class="num">${price}</div>
              <div class="num ${isUp ? 'up' : 'down'}" style="font-size:11px">${pct}</div>
            </div>
          </div>
          <div class="watch-actions">
            <button type="button" class="btn btn-ghost btn-xs" data-watch-buy="${escapeHtml(sym)}" title="Buy ${escapeHtml(sym)}">+</button>
            <button type="button" class="btn btn-ghost btn-xs" data-watch-remove="${escapeHtml(sym)}" aria-label="Remove ${escapeHtml(sym)} from watchlist">&times;</button>
          </div>
        </li>
      `;
    })
    .join('');
}

function openPositionModal({ symbol = '', action = 'buy' } = {}) {
  const clean = normalizeTicker(symbol);
  const existing = state.holdings.find((h) => h.symbol === clean);
  const quote = quotesMap.get(clean);
  const mult = getBaseMultiplier();

  $('pos-error').classList.add('hidden');
  $('pos-symbol').value = clean;
  $('pos-action').value = action;
  $('pos-date').value = new Date().toISOString().slice(0, 10);
  $('pos-sector').value = existing?.sector || quote?.sector || '';
  $('pos-notes').value = existing?.notes || '';

  if (action === 'edit' && existing) {
    $('modal-position-title').textContent = `Edit ${clean} Position`;
    $('pos-shares').value = existing.shares;
    $('pos-price').value = (existing.avgCost * mult).toFixed(2);
  } else if (action === 'sell' && existing) {
    $('modal-position-title').textContent = `Sell ${clean} Shares`;
    $('pos-shares').value = existing.shares;
    $('pos-price').value = (quote?.price ?? existing.avgCost * mult).toFixed(2);
  } else {
    $('modal-position-title').textContent = clean ? `Buy ${clean}` : 'Add Stock Position';
    $('pos-shares').value = '';
    $('pos-price').value = quote ? quote.price.toFixed(2) : '';
  }

  $('modal-position').showModal();
  (clean ? $('pos-shares') : $('pos-symbol')).focus();
}

function openAlertModal(symbol = selectedSymbol) {
  const clean = normalizeTicker(symbol);
  const q = quotesMap.get(clean);
  $('alert-error').classList.add('hidden');
  $('alert-symbol').value = clean;
  $('alert-condition').value = 'above';
  $('alert-target').value = q ? (q.price * 1.05).toFixed(2) : '';
  $('modal-alert').showModal();
  $('alert-target').focus();
}

async function syncAll() {
  try {
    await fetchQuotes();
    renderDashboard();
    await fetchAndRenderChart();
  } catch (err) {
    if (err?.name === 'AbortError') return;
    showToast(err.message || 'Failed to sync market data', 'warn');
  }
}

function resetAutoRefreshTimer() {
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
  if (state.settings.autoRefresh) {
    refreshTimer = setInterval(syncAll, 10_000);
  }
}

function selectStock(symbol) {
  const clean = normalizeTicker(symbol);
  if (!clean) return;
  selectedSymbol = clean;
  chartMode = 'stock';
  $('tab-chart-stock').classList.add('active');
  $('tab-chart-stock').setAttribute('aria-selected', 'true');
  $('tab-chart-portfolio').classList.remove('active');
  $('tab-chart-portfolio').setAttribute('aria-selected', 'false');
  renderDashboard();
  syncAll();
}

function bindAuthEvents() {
  $('auth-tab-login').addEventListener('click', () => switchAuthTab('login'));
  $('auth-tab-signup').addEventListener('click', () => switchAuthTab('signup'));

  async function performLogin(email, password) {
    const errEl = $('login-error');
    errEl.classList.add('hidden');
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password })
    });
    const data = await res.json();
    if (!res.ok) {
      errEl.textContent = data.error || 'Sign in failed.';
      errEl.classList.remove('hidden');
      return;
    }
    showToast(`Welcome back, ${data.user.name}`);
    await enterAppForUser(data.user);
  }

  $('form-login').addEventListener('submit', async (e) => {
    e.preventDefault();
    await performLogin($('login-email').value, $('login-password').value);
  });

  $('btn-demo-login').addEventListener('click', async () => {
    await performLogin('demo@pulsefolio.app', 'demo1234');
  });

  $('form-signup').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('signup-error');
    errEl.classList.add('hidden');
    const res = await fetch('/api/auth/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: $('signup-name').value,
        email: $('signup-email').value,
        password: $('signup-password').value,
        includeSample: $('signup-sample').checked
      })
    });
    const data = await res.json();
    if (!res.ok) {
      errEl.textContent = data.error || 'Account creation failed.';
      errEl.classList.remove('hidden');
      return;
    }
    showToast(`Account created for ${data.user.name}`, 'up');
    await enterAppForUser(data.user);
  });

  $('btn-logout').addEventListener('click', async () => {
    await fetch('/api/auth/logout', { method: 'POST' }).catch(() => {});
    showToast('Signed out');
    showAuthView('login');
  });
}

function bindEvents() {
  // Global search & keyboard shortcuts
  const searchInput = $('global-search');
  const dropdown = $('search-results');

  document.addEventListener('keydown', (e) => {
    if (e.key === '/' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) {
      e.preventDefault();
      searchInput.focus();
    } else if (e.key === 'Escape') {
      dropdown.classList.add('hidden');
      searchInput.setAttribute('aria-expanded', 'false');
    }
  });

  searchInput.addEventListener('input', () => {
    clearTimeout(searchDebounce);
    const q = searchInput.value.trim();
    if (!q) {
      dropdown.classList.add('hidden');
      searchInput.setAttribute('aria-expanded', 'false');
      return;
    }
    searchDebounce = setTimeout(async () => {
      const res = await fetch(`/api/search?q=${encodeURIComponent(q)}`);
      const data = await res.json();
      const items = data.results || [];
      if (!items.length) {
        dropdown.classList.add('hidden');
        return;
      }
      dropdown.innerHTML = items
        .map(
          (item) => `
          <div class="search-item" role="option" data-search-sym="${escapeHtml(item.symbol)}">
            <div class="search-item-left">
              <span class="search-item-sym">${escapeHtml(item.symbol)}</span>
              <span class="search-item-name">${escapeHtml(item.name)} · ${escapeHtml(item.sector)}</span>
            </div>
            <div class="search-item-actions">
              <button type="button" class="btn btn-ghost btn-xs" data-search-inspect="${escapeHtml(item.symbol)}">Chart</button>
              <button type="button" class="btn btn-ghost btn-xs" data-search-watch="${escapeHtml(item.symbol)}">Watch</button>
              <button type="button" class="btn btn-primary btn-xs" data-search-buy="${escapeHtml(item.symbol)}">+ Buy</button>
            </div>
          </div>`
        )
        .join('');
      dropdown.classList.remove('hidden');
      searchInput.setAttribute('aria-expanded', 'true');
    }, 150);
  });

  dropdown.addEventListener('click', (e) => {
    const inspectBtn = e.target.closest('[data-search-inspect]');
    const watchBtn = e.target.closest('[data-search-watch]');
    const buyBtn = e.target.closest('[data-search-buy]');
    const row = e.target.closest('[data-search-sym]');

    if (watchBtn) {
      const sym = watchBtn.dataset.searchWatch;
      if (!state.watchlist.includes(sym)) {
        state.watchlist.push(sym);
        persistState();
        showToast(`Added ${sym} to watchlist`);
        syncAll();
      }
    } else if (buyBtn) {
      openPositionModal({ symbol: buyBtn.dataset.searchBuy, action: 'buy' });
    } else if (inspectBtn || row) {
      const sym = inspectBtn?.dataset.searchInspect || row?.dataset.searchSym;
      selectStock(sym);
    }
    dropdown.classList.add('hidden');
    searchInput.value = '';
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest('.search-wrap')) {
      dropdown.classList.add('hidden');
    }
  });

  // Topbar controls
  $('feed-mode-select').addEventListener('change', (e) => {
    state.settings.feedMode = e.target.value;
    persistState();
    syncAll();
  });

  $('currency-select').addEventListener('change', (e) => {
    state.settings.currency = e.target.value === 'EUR' ? 'EUR' : 'USD';
    persistState();
    applyThemeAndPrivacy();
    showToast(`Switched feed & display currency to ${state.settings.currency}`);
    syncAll();
  });

  $('btn-refresh').addEventListener('click', syncAll);

  $('btn-auto-refresh').addEventListener('click', () => {
    state.settings.autoRefresh = !state.settings.autoRefresh;
    persistState();
    applyThemeAndPrivacy();
    resetAutoRefreshTimer();
  });

  $('btn-privacy').addEventListener('click', () => {
    state.settings.privacyMasked = !state.settings.privacyMasked;
    persistState();
    applyThemeAndPrivacy();
    renderDashboard();
    fetchAndRenderChart();
  });

  $('btn-theme').addEventListener('click', () => {
    state.settings.theme = state.settings.theme === 'dark' ? 'light' : 'dark';
    persistState();
    applyThemeAndPrivacy();
  });

  $('btn-add-position').addEventListener('click', () => openPositionModal({ action: 'buy' }));
  $('btn-empty-add').addEventListener('click', () => openPositionModal({ action: 'buy' }));
  $('btn-data-tools').addEventListener('click', () => $('modal-data').showModal());

  // Chart tabs & controls
  $('tab-chart-stock').addEventListener('click', () => {
    chartMode = 'stock';
    $('tab-chart-stock').classList.add('active');
    $('tab-chart-stock').setAttribute('aria-selected', 'true');
    $('tab-chart-portfolio').classList.remove('active');
    $('tab-chart-portfolio').setAttribute('aria-selected', 'false');
    renderDashboard();
    fetchAndRenderChart().catch((err) => { if (err?.name !== 'AbortError') throw err; });
  });

  $('tab-chart-portfolio').addEventListener('click', () => {
    chartMode = 'portfolio';
    $('tab-chart-portfolio').classList.add('active');
    $('tab-chart-portfolio').setAttribute('aria-selected', 'true');
    $('tab-chart-stock').classList.remove('active');
    $('tab-chart-stock').setAttribute('aria-selected', 'false');
    renderDashboard();
    fetchAndRenderChart().catch((err) => { if (err?.name !== 'AbortError') throw err; });
  });

  $('chart-range-group').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-range]');
    if (!btn) return;
    chartRange = btn.dataset.range;
    for (const b of $('chart-range-group').querySelectorAll('button')) {
      b.classList.toggle('active', b === btn);
    }
    fetchAndRenderChart();
  });

  $('chart-type-group').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-chart-type]');
    if (!btn) return;
    chartType = btn.dataset.chartType;
    for (const b of $('chart-type-group').querySelectorAll('button')) {
      b.classList.toggle('active', b === btn);
    }
    fetchAndRenderChart();
  });

  $('btn-chart-buy').addEventListener('click', () => openPositionModal({ symbol: selectedSymbol, action: 'buy' }));
  $('btn-chart-watch').addEventListener('click', () => {
    if (state.watchlist.includes(selectedSymbol)) {
      state.watchlist = state.watchlist.filter((s) => s !== selectedSymbol);
      showToast(`Removed ${selectedSymbol} from watchlist`);
    } else {
      state.watchlist.push(selectedSymbol);
      showToast(`Added ${selectedSymbol} to watchlist`);
    }
    persistState();
    renderDashboard();
    fetchAndRenderChart();
    syncAll();
  });
  $('btn-chart-alert').addEventListener('click', () => openAlertModal(selectedSymbol));

  // Panel tabs
  for (const tab of document.querySelectorAll('[data-panel]')) {
    tab.addEventListener('click', () => {
      activePanel = tab.dataset.panel;
      for (const t of document.querySelectorAll('[data-panel]')) {
        const active = t === tab;
        t.classList.toggle('active', active);
        t.setAttribute('aria-selected', String(active));
      }
      $('panel-holdings').classList.toggle('hidden', activePanel !== 'holdings');
      $('panel-transactions').classList.toggle('hidden', activePanel !== 'transactions');
      $('panel-alerts').classList.toggle('hidden', activePanel !== 'alerts');
      $('holdings-filters').classList.toggle('hidden', activePanel !== 'holdings');
    });
  }

  // Holdings sorting & filtering
  $('holdings-filter-input').addEventListener('input', () => renderDashboard());
  $('sector-filter-select').addEventListener('change', () => renderDashboard());

  for (const btn of document.querySelectorAll('.sort-btn')) {
    btn.addEventListener('click', () => {
      const key = btn.dataset.sort;
      if (sortKey === key) {
        sortDir = sortDir === 'desc' ? 'asc' : 'desc';
      } else {
        sortKey = key;
        sortDir = key === 'symbol' ? 'asc' : 'desc';
      }
      for (const b of document.querySelectorAll('.sort-btn')) {
        b.classList.toggle('active', b === btn);
      }
      renderDashboard();
    });
  }

  $('holdings-tbody').addEventListener('click', (e) => {
    const actionBtn = e.target.closest('[data-row-action]');
    if (actionBtn) {
      e.stopPropagation();
      const sym = actionBtn.dataset.symbol;
      const act = actionBtn.dataset.rowAction;
      if (act === 'remove') {
        state.holdings = state.holdings.filter((h) => h.symbol !== sym);
        persistState();
        showToast(`Removed ${sym} from portfolio`);
        syncAll();
      } else {
        openPositionModal({ symbol: sym, action: act });
      }
      return;
    }
    const row = e.target.closest('tr[data-symbol]');
    if (row) {
      selectStock(row.dataset.symbol);
    }
  });

  // Allocation toggle
  for (const btn of document.querySelectorAll('[data-alloc]')) {
    btn.addEventListener('click', () => {
      allocMode = btn.dataset.alloc;
      for (const b of document.querySelectorAll('[data-alloc]')) {
        b.classList.toggle('active', b === btn);
      }
      renderDashboard();
    });
  }

  // Watchlist add/click/remove
  $('watchlist-add-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const sym = normalizeTicker($('watchlist-input').value);
    if (!sym) return;
    if (!state.watchlist.includes(sym)) {
      state.watchlist.push(sym);
      persistState();
      showToast(`Added ${sym} to watchlist`);
    }
    $('watchlist-input').value = '';
    selectStock(sym);
  });

  $('watchlist-items').addEventListener('click', (e) => {
    const buyBtn = e.target.closest('[data-watch-buy]');
    const remBtn = e.target.closest('[data-watch-remove]');
    const item = e.target.closest('[data-watch-symbol]');
    if (buyBtn) {
      e.stopPropagation();
      openPositionModal({ symbol: buyBtn.dataset.watchBuy, action: 'buy' });
    } else if (remBtn) {
      e.stopPropagation();
      const sym = remBtn.dataset.watchRemove;
      state.watchlist = state.watchlist.filter((s) => s !== sym);
      persistState();
      renderDashboard();
    } else if (item) {
      selectStock(item.dataset.watchSymbol);
    }
  });

  // Modal close buttons
  for (const btn of document.querySelectorAll('[data-close]')) {
    btn.addEventListener('click', () => $(btn.dataset.close).close());
  }

  // Position form submit
  $('form-position').addEventListener('submit', (e) => {
    e.preventDefault();
    const errEl = $('pos-error');
    errEl.classList.add('hidden');
    try {
      const symbol = normalizeTicker($('pos-symbol').value);
      const action = $('pos-action').value;
      const shares = Number($('pos-shares').value);
      const enteredPrice = Number($('pos-price').value);
      const mult = getBaseMultiplier();
      const basePrice = mult > 0 ? Math.round((enteredPrice / mult) * 10000) / 10000 : enteredPrice;
      const date = $('pos-date').value;
      const sector = $('pos-sector').value.trim();
      const notes = $('pos-notes').value.trim();

      state = applyPositionAction(state, { symbol, action, shares, price: basePrice, date, sector, notes });
      persistState();
      selectedSymbol = symbol;
      $('modal-position').close();
      showToast(`Saved ${action.toUpperCase()} for ${symbol}`);
      syncAll();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });

  // Alert modal & list
  $('btn-new-alert').addEventListener('click', () => openAlertModal(selectedSymbol));

  $('form-alert').addEventListener('submit', (e) => {
    e.preventDefault();
    const errEl = $('alert-error');
    errEl.classList.add('hidden');
    const symbol = normalizeTicker($('alert-symbol').value);
    const condition = $('alert-condition').value;
    const enteredTarget = Number($('alert-target').value);
    if (!symbol || !Number.isFinite(enteredTarget) || enteredTarget <= 0) {
      errEl.textContent = 'Enter a valid ticker and target price.';
      errEl.classList.remove('hidden');
      return;
    }
    const mult = getBaseMultiplier();
    const targetPrice = mult > 0 ? Math.round((enteredTarget / mult) * 10000) / 10000 : enteredTarget;
    state.alerts.unshift({
      id: `al-${Date.now()}`,
      symbol,
      condition,
      targetPrice,
      triggered: false,
      createdAt: new Date().toISOString().slice(0, 10)
    });
    persistState();
    $('modal-alert').close();
    showToast(`Alert created for ${symbol} ${condition} ${fmt(enteredTarget)}`);
    syncAll();
  });

  $('alerts-list').addEventListener('click', (e) => {
    const del = e.target.closest('[data-delete-alert]');
    if (!del) return;
    state.alerts = state.alerts.filter((a) => a.id !== del.dataset.deleteAlert);
    persistState();
    renderDashboard();
  });

  // Backup / Import / Reset
  $('btn-export-json').addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `pulsefolio-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  });

  $('btn-export-csv').addEventListener('click', () => {
    const currency = getActiveCurrency();
    const summary = computePortfolioSummary(state.holdings, quotesMap, getBaseMultiplier());
    const csv = exportHoldingsToCsv(summary.rows, currency);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `pulsefolio-holdings-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  });

  $('import-json-file').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      state = sanitizeState(parsed);
      persistState();
      selectedSymbol = state.holdings[0]?.symbol || state.watchlist[0] || 'AAPL';
      $('modal-data').close();
      showToast('Portfolio backup restored');
      applyThemeAndPrivacy();
      syncAll();
    } catch {
      showToast('Invalid JSON backup file', 'warn');
    }
    e.target.value = '';
  });

  $('btn-reset-demo').addEventListener('click', () => {
    state = createSampleState();
    persistState();
    selectedSymbol = state.holdings[0]?.symbol || 'AAPL';
    $('modal-data').close();
    showToast('Loaded sample portfolio');
    applyThemeAndPrivacy();
    syncAll();
  });

  $('btn-clear-all').addEventListener('click', () => {
    state = {
      ...state,
      holdings: [],
      watchlist: [],
      transactions: [],
      alerts: []
    };
    persistState();
    $('modal-data').close();
    showToast('Cleared portfolio data', 'warn');
    syncAll();
  });
}

async function init() {
  bindAuthEvents();
  bindEvents();
  try {
    const res = await fetch('/api/auth/me');
    const data = await res.json();
    if (data.authenticated && data.user) {
      await enterAppForUser(data.user);
      return;
    }
  } catch {
    // Fall through to login view
  }
  showAuthView('login');
}

init();
