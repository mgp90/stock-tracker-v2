/**
 * Pure portfolio state & financial calculation utilities + localStorage persistence.
 */

const STORAGE_KEY = 'pulsefolio_state_v1';

export function normalizeTicker(raw) {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9.-]/g, '')
    .slice(0, 10);
}

export function createSampleState() {
  const today = new Date().toISOString().slice(0, 10);
  return {
    holdings: [
      { symbol: 'AAPL', shares: 18, avgCost: 194.5, date: '2025-04-12', sector: 'Technology', notes: 'Core tech holding' },
      { symbol: 'MSFT', shares: 9, avgCost: 392.0, date: '2025-06-03', sector: 'Technology', notes: 'Cloud & AI growth' },
      { symbol: 'NVDA', shares: 28, avgCost: 108.25, date: '2025-07-18', sector: 'Technology', notes: 'Semiconductors' },
      { symbol: 'SPY', shares: 12, avgCost: 538.4, date: '2025-02-10', sector: 'ETF', notes: 'S&P 500 index core' },
      { symbol: 'AMZN', shares: 14, avgCost: 184.0, date: '2025-08-22', sector: 'Consumer', notes: 'AWS + retail' },
      { symbol: 'JPM', shares: 10, avgCost: 215.5, date: '2025-09-14', sector: 'Financials', notes: 'Banking dividend' }
    ],
    watchlist: ['GOOGL', 'META', 'TSLA', 'PLTR', 'QQQ'],
    transactions: [
      { id: 'tx-1', date: '2025-02-10', type: 'BUY', symbol: 'SPY', shares: 12, price: 538.4, notes: 'S&P 500 index core' },
      { id: 'tx-2', date: '2025-04-12', type: 'BUY', symbol: 'AAPL', shares: 18, price: 194.5, notes: 'Core tech holding' },
      { id: 'tx-3', date: '2025-06-03', type: 'BUY', symbol: 'MSFT', shares: 9, price: 392.0, notes: 'Cloud & AI growth' },
      { id: 'tx-4', date: '2025-07-18', type: 'BUY', symbol: 'NVDA', shares: 28, price: 108.25, notes: 'Semiconductors' },
      { id: 'tx-5', date: '2025-08-22', type: 'BUY', symbol: 'AMZN', shares: 14, price: 184.0, notes: 'AWS + retail' },
      { id: 'tx-6', date: '2025-09-14', type: 'BUY', symbol: 'JPM', shares: 10, price: 215.5, notes: 'Banking dividend' }
    ],
    alerts: [
      { id: 'al-1', symbol: 'AAPL', condition: 'above', targetPrice: 235.0, triggered: false, createdAt: today },
      { id: 'al-2', symbol: 'NVDA', condition: 'below', targetPrice: 130.0, triggered: false, createdAt: today }
    ],
    settings: {
      theme: 'dark',
      feedMode: 'auto',
      currency: 'USD',
      autoRefresh: true,
      privacyMasked: false
    }
  };
}

export function loadState(userId = '') {
  if (typeof localStorage === 'undefined') {
    return createSampleState();
  }
  const key = userId ? `${STORAGE_KEY}_${userId}` : STORAGE_KEY;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) {
      const sample = createSampleState();
      saveState(sample, userId);
      return sample;
    }
    const parsed = JSON.parse(raw);
    return sanitizeState(parsed);
  } catch {
    return createSampleState();
  }
}

export function saveState(state, userId = '') {
  if (typeof localStorage === 'undefined') return;
  const key = userId ? `${STORAGE_KEY}_${userId}` : STORAGE_KEY;
  try {
    localStorage.setItem(key, JSON.stringify(state));
  } catch {
    // Ignore storage quota errors
  }
}

export function sanitizeState(raw) {
  const base = createSampleState();
  if (!raw || typeof raw !== 'object') return base;
  return {
    holdings: Array.isArray(raw.holdings)
      ? raw.holdings
          .filter((h) => h && normalizeTicker(h.symbol) && Number(h.shares) > 0 && Number(h.avgCost) >= 0)
          .map((h) => ({
            symbol: normalizeTicker(h.symbol),
            shares: Number(h.shares),
            avgCost: Number(h.avgCost),
            date: String(h.date || new Date().toISOString().slice(0, 10)),
            sector: String(h.sector || ''),
            notes: String(h.notes || '')
          }))
      : base.holdings,
    watchlist: Array.isArray(raw.watchlist)
      ? [...new Set(raw.watchlist.map(normalizeTicker).filter(Boolean))]
      : base.watchlist,
    transactions: Array.isArray(raw.transactions) ? raw.transactions : [],
    alerts: Array.isArray(raw.alerts) ? raw.alerts : [],
    settings: {
      ...base.settings,
      ...(raw.settings && typeof raw.settings === 'object' ? raw.settings : {}),
      currency: raw.settings?.currency === 'EUR' ? 'EUR' : 'USD'
    }
  };
}

/**
 * Applies a buy, edit, or sell action immutably and records a transaction.
 */
export function applyPositionAction(state, { symbol, action, shares, price, date, sector, notes }) {
  const clean = normalizeTicker(symbol);
  const qty = Number(shares);
  const unitPrice = Number(price);
  if (!clean) throw new Error('Ticker symbol is required.');
  if (!Number.isFinite(qty) || qty <= 0) throw new Error('Shares must be greater than 0.');
  if (!Number.isFinite(unitPrice) || unitPrice <= 0) throw new Error('Price must be greater than 0.');

  const tradeDate = date || new Date().toISOString().slice(0, 10);
  const nextHoldings = state.holdings.map((h) => ({ ...h }));
  const idx = nextHoldings.findIndex((h) => h.symbol === clean);
  let txType = 'BUY';

  if (action === 'sell') {
    if (idx === -1) {
      throw new Error(`You do not currently hold ${clean}.`);
    }
    const current = nextHoldings[idx];
    if (qty > current.shares + 1e-8) {
      throw new Error(`Cannot sell ${qty} shares of ${clean}; you only hold ${current.shares}.`);
    }
    const remaining = current.shares - qty;
    if (remaining <= 1e-6) {
      nextHoldings.splice(idx, 1);
    } else {
      current.shares = Number(remaining.toFixed(6));
    }
    txType = 'SELL';
  } else if (action === 'edit') {
    const updated = {
      symbol: clean,
      shares: qty,
      avgCost: unitPrice,
      date: tradeDate,
      sector: sector || (idx >= 0 ? nextHoldings[idx].sector : ''),
      notes: notes ?? (idx >= 0 ? nextHoldings[idx].notes : '')
    };
    if (idx >= 0) {
      nextHoldings[idx] = updated;
    } else {
      nextHoldings.push(updated);
    }
    txType = 'ADJUST';
  } else {
    // Buy / Add shares -> weighted average cost basis
    if (idx >= 0) {
      const existing = nextHoldings[idx];
      const totalShares = existing.shares + qty;
      const totalCost = existing.shares * existing.avgCost + qty * unitPrice;
      existing.shares = Number(totalShares.toFixed(6));
      existing.avgCost = Number((totalCost / totalShares).toFixed(4));
      if (sector) existing.sector = sector;
      if (notes) existing.notes = notes;
    } else {
      nextHoldings.push({
        symbol: clean,
        shares: qty,
        avgCost: unitPrice,
        date: tradeDate,
        sector: sector || '',
        notes: notes || ''
      });
    }
    txType = 'BUY';
  }

  const tx = {
    id: `tx-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    date: tradeDate,
    type: txType,
    symbol: clean,
    shares: qty,
    price: unitPrice,
    notes: notes || ''
  };

  return {
    ...state,
    holdings: nextHoldings,
    transactions: [tx, ...state.transactions]
  };
}

export function computePortfolioSummary(holdings, quotesMap, displayMultiplier = 1) {
  let totalValue = 0;
  let totalCost = 0;
  let totalDayChange = 0;

  const enriched = holdings.map((h) => {
    const quote = quotesMap.get(h.symbol);
    const displayAvgCost = h.avgCost * displayMultiplier;
    const price = quote ? quote.price : displayAvgCost;
    const prevClose = quote ? quote.previousClose : displayAvgCost;
    const dayChangePerShare = quote ? quote.change : 0;
    const dayChangePercent = quote ? quote.changePercent : 0;
    const marketValue = h.shares * price;
    const costBasis = h.shares * displayAvgCost;
    const totalReturn = marketValue - costBasis;
    const totalReturnPercent = costBasis > 0 ? (totalReturn / costBasis) * 100 : 0;
    const dayChangeValue = h.shares * (price - prevClose);

    totalValue += marketValue;
    totalCost += costBasis;
    totalDayChange += dayChangeValue;

    return {
      ...h,
      displayAvgCost,
      name: quote?.name || `${h.symbol} Corp.`,
      sector: h.sector || quote?.sector || 'Other',
      price,
      change: dayChangePerShare,
      changePercent: dayChangePercent,
      sparkline: quote?.sparkline || [displayAvgCost, price],
      marketValue,
      costBasis,
      totalReturn,
      totalReturnPercent,
      dayChangeValue,
      weight: 0
    };
  });

  for (const row of enriched) {
    row.weight = totalValue > 0 ? (row.marketValue / totalValue) * 100 : 0;
  }

  const totalReturn = totalValue - totalCost;
  const totalReturnPercent = totalCost > 0 ? (totalReturn / totalCost) * 100 : 0;
  const previousTotal = totalValue - totalDayChange;
  const totalDayChangePercent = previousTotal > 0 ? (totalDayChange / previousTotal) * 100 : 0;

  let topMover = null;
  for (const row of enriched) {
    if (!topMover || Math.abs(row.changePercent) > Math.abs(topMover.changePercent)) {
      topMover = row;
    }
  }

  return {
    rows: enriched,
    totalValue,
    totalCost,
    totalReturn,
    totalReturnPercent,
    totalDayChange,
    totalDayChangePercent,
    topMover
  };
}

export function evaluatePriceAlerts(alerts, quotesMap, displayMultiplier = 1) {
  const newlyTriggered = [];
  const nextAlerts = alerts.map((al) => {
    const quote = quotesMap.get(al.symbol);
    if (!quote || al.triggered) return al;
    const targetInDisplay = al.targetPrice * displayMultiplier;
    const hit =
      (al.condition === 'above' && quote.price >= targetInDisplay) ||
      (al.condition === 'below' && quote.price <= targetInDisplay);
    if (hit) {
      const triggeredPriceBase = displayMultiplier > 0 ? quote.price / displayMultiplier : quote.price;
      const updated = {
        ...al,
        triggered: true,
        triggeredPrice: triggeredPriceBase,
        triggeredDisplayPrice: quote.price,
        triggeredAt: new Date().toISOString()
      };
      newlyTriggered.push(updated);
      return updated;
    }
    return al;
  });
  return { nextAlerts, newlyTriggered };
}

export function exportHoldingsToCsv(rows, currency = 'USD') {
  const header = ['Symbol', 'Name', 'Sector', 'Currency', 'Shares', 'AvgCost', 'Price', 'MarketValue', 'TotalReturn', 'TotalReturnPct', 'WeightPct'];
  const lines = [header.join(',')];
  for (const r of rows) {
    const avg = typeof r.displayAvgCost === 'number' ? r.displayAvgCost : r.avgCost;
    const cells = [
      r.symbol,
      `"${String(r.name || '').replace(/"/g, '""')}"`,
      `"${String(r.sector || '').replace(/"/g, '""')}"`,
      currency,
      r.shares,
      avg.toFixed(2),
      r.price.toFixed(2),
      r.marketValue.toFixed(2),
      r.totalReturn.toFixed(2),
      r.totalReturnPercent.toFixed(2),
      r.weight.toFixed(2)
    ];
    lines.push(cells.join(','));
  }
  return lines.join('\n');
}
