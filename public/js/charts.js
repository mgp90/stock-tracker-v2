/**
 * High-DPI Canvas interactive price/portfolio chart + SVG sparklines & allocation donut.
 */

const PALETTE = [
  '#3b82f6',
  '#10b981',
  '#8b5cf6',
  '#f59e0b',
  '#ec4899',
  '#06b6d4',
  '#f97316',
  '#6366f1'
];

export function getCurrencySymbol(currency = 'USD') {
  return currency === 'EUR' ? '€' : '$';
}

export function formatMoney(value, currency = 'USD') {
  const num = Number(value) || 0;
  const sign = num < 0 ? '-' : '';
  const sym = getCurrencySymbol(currency);
  return `${sign}${sym}${Math.abs(num).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })}`;
}

export function formatSignedMoney(value, currency = 'USD') {
  const num = Number(value) || 0;
  const sign = num > 0 ? '+' : num < 0 ? '-' : '';
  const sym = getCurrencySymbol(currency);
  return `${sign}${sym}${Math.abs(num).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })}`;
}

export function formatPercent(value) {
  const num = Number(value) || 0;
  const sign = num > 0 ? '+' : '';
  return `${sign}${num.toFixed(2)}%`;
}

export function createSparklineSvg(values, isPositive) {
  if (!Array.isArray(values) || values.length < 2) {
    return '<span class="muted-text">—</span>';
  }
  const width = 76;
  const height = 24;
  const pad = 2;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const coords = values.map((v, i) => {
    const x = pad + (i / (values.length - 1)) * (width - pad * 2);
    const y = height - pad - ((v - min) / span) * (height - pad * 2);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const stroke = isPositive ? 'var(--up)' : 'var(--down)';
  return `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" aria-hidden="true">
    <polyline fill="none" stroke="${stroke}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" points="${coords.join(' ')}" />
  </svg>`;
}

export function renderAllocationDonut({ container, legendEl, slices, centerLabel, centerValue, masked }) {
  if (!slices.length) {
    container.innerHTML = '<div class="empty-state">No holdings</div>';
    legendEl.innerHTML = '';
    return;
  }

  const size = 190;
  const cx = size / 2;
  const cy = size / 2;
  const r = 70;
  const strokeWidth = 24;
  const circumference = 2 * Math.PI * r;
  let offset = 0;

  const total = slices.reduce((sum, s) => sum + s.value, 0) || 1;
  const arcs = slices.map((slice, idx) => {
    const pct = slice.value / total;
    const dash = pct * circumference;
    const color = PALETTE[idx % PALETTE.length];
    const el = `<circle cx="${cx}" cy="${cy}" r="${r}" fill="transparent"
      stroke="${color}" stroke-width="${strokeWidth}"
      stroke-dasharray="${dash.toFixed(2)} ${(circumference - dash).toFixed(2)}"
      stroke-dashoffset="${(-offset).toFixed(2)}"
      transform="rotate(-90 ${cx} ${cy})" />`;
    offset += dash;
    return { ...slice, color, pct: pct * 100, svg: el };
  });

  const displayCenterVal = masked ? '•••••' : centerValue;

  container.innerHTML = `
    <svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" role="img" aria-label="Portfolio allocation chart">
      ${arcs.map((a) => a.svg).join('')}
      <text x="${cx}" y="${cy - 6}" text-anchor="middle" fill="var(--text-muted)" font-size="11" font-weight="600">${centerLabel}</text>
      <text x="${cx}" y="${cy + 14}" text-anchor="middle" fill="var(--text)" font-size="15" font-weight="700">${displayCenterVal}</text>
    </svg>
  `;

  legendEl.innerHTML = arcs
    .map(
      (a) => `
      <li class="legend-item">
        <span class="legend-left">
          <span class="legend-swatch" style="background:${a.color}"></span>
          <span>${a.label}</span>
        </span>
        <span class="num">${a.pct.toFixed(1)}%</span>
      </li>`
    )
    .join('');
}

export class InteractivePriceChart {
  constructor(canvas, tooltipEl) {
    this.canvas = canvas;
    this.tooltipEl = tooltipEl;
    this.points = [];
    this.range = '1M';
    this.chartType = 'area';
    this.costLine = null;
    this.hoverIndex = -1;
    this.masked = false;
    this.currency = 'USD';

    this._bindEvents();
  }

  _bindEvents() {
    this.canvas.addEventListener('mousemove', (e) => {
      if (!this.points.length) return;
      const rect = this.canvas.getBoundingClientRect();
      const relX = e.clientX - rect.left;
      const padLeft = 14;
      const padRight = 64;
      const plotW = Math.max(1, rect.width - padLeft - padRight);
      const ratio = Math.min(1, Math.max(0, (relX - padLeft) / plotW));
      const idx = Math.round(ratio * (this.points.length - 1));
      if (idx !== this.hoverIndex) {
        this.hoverIndex = idx;
        this.draw();
      }
      this._updateTooltip(e.clientX - rect.left, e.clientY - rect.top, rect.width);
    });

    this.canvas.addEventListener('mouseleave', () => {
      this.hoverIndex = -1;
      this.tooltipEl.classList.add('hidden');
      this.draw();
    });

    window.addEventListener('resize', () => this.draw());
  }

  setData({ points, range, chartType = 'area', costLine = null, masked = false, currency = 'USD' }) {
    this.points = points || [];
    this.range = range || '1M';
    this.chartType = chartType;
    this.costLine = costLine;
    this.masked = masked;
    this.currency = currency || 'USD';
    this.hoverIndex = -1;
    this.tooltipEl.classList.add('hidden');
    this.draw();
  }

  _formatTime(ts) {
    const d = new Date(ts);
    if (this.range === '1D' || this.range === '1W') {
      return d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    }
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  }

  _updateTooltip(mouseX, mouseY, containerWidth) {
    const pt = this.points[this.hoverIndex];
    if (!pt) {
      this.tooltipEl.classList.add('hidden');
      return;
    }
    const first = this.points[0].close;
    const diff = pt.close - first;
    const pct = first ? (diff / first) * 100 : 0;
    const cls = diff >= 0 ? 'up' : 'down';
    const priceStr = this.masked ? '••••' : formatMoney(pt.close, this.currency);

    let ohlcHtml = '';
    if (this.chartType === 'candles' && typeof pt.open === 'number') {
      ohlcHtml = this.masked
        ? ''
        : `<div class="muted-text">O ${formatMoney(pt.open, this.currency)} · H ${formatMoney(pt.high, this.currency)} · L ${formatMoney(pt.low, this.currency)}</div>`;
    }

    this.tooltipEl.innerHTML = `
      <div><strong>${priceStr}</strong> <span class="${cls}">${formatPercent(pct)}</span></div>
      ${ohlcHtml}
      <div class="muted-text">${this._formatTime(pt.timestamp)}</div>
    `;
    this.tooltipEl.classList.remove('hidden');

    const tipW = this.tooltipEl.offsetWidth || 150;
    const left = mouseX + 14 + tipW > containerWidth ? Math.max(8, mouseX - tipW - 14) : mouseX + 14;
    const top = Math.max(8, mouseY - 36);
    this.tooltipEl.style.left = `${left}px`;
    this.tooltipEl.style.top = `${top}px`;
  }

  draw() {
    const canvas = this.canvas;
    const rect = canvas.getBoundingClientRect();
    const width = rect.width || canvas.parentElement?.clientWidth || 680;
    const height = rect.height || 290;
    const dpr = window.devicePixelRatio || 1;

    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);

    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const styles = getComputedStyle(document.documentElement);
    const borderCol = styles.getPropertyValue('--border').trim() || '#253147';
    const textMuted = styles.getPropertyValue('--text-muted').trim() || '#93a1ba';
    const upCol = styles.getPropertyValue('--up').trim() || '#10b981';
    const downCol = styles.getPropertyValue('--down').trim() || '#ef4444';
    const accentCol = styles.getPropertyValue('--accent').trim() || '#3b82f6';

    if (!this.points.length) {
      ctx.fillStyle = textMuted;
      ctx.font = '13px sans-serif';
      ctx.fillText('No chart data available', 20, height / 2);
      return;
    }

    const pad = { top: 16, right: 64, bottom: 28, left: 14 };
    const plotW = Math.max(20, width - pad.left - pad.right);
    const plotH = Math.max(20, height - pad.top - pad.bottom);

    let min = Infinity;
    let max = -Infinity;
    for (const p of this.points) {
      const lo = this.chartType === 'candles' ? p.low : p.close;
      const hi = this.chartType === 'candles' ? p.high : p.close;
      if (lo < min) min = lo;
      if (hi > max) max = hi;
    }
    if (typeof this.costLine === 'number' && Number.isFinite(this.costLine)) {
      min = Math.min(min, this.costLine);
      max = Math.max(max, this.costLine);
    }

    const rangePad = (max - min) * 0.08 || max * 0.02 || 1;
    min -= rangePad;
    max += rangePad;
    const span = max - min || 1;

    const xFor = (i) => pad.left + (this.points.length === 1 ? plotW / 2 : (i / (this.points.length - 1)) * plotW);
    const yFor = (val) => pad.top + (1 - (val - min) / span) * plotH;

    // Gridlines & right price axis
    ctx.strokeStyle = borderCol;
    ctx.lineWidth = 1;
    ctx.fillStyle = textMuted;
    ctx.font = '11px Inter, sans-serif';
    ctx.textAlign = 'left';

    const gridRows = 4;
    for (let r = 0; r <= gridRows; r += 1) {
      const ratio = r / gridRows;
      const y = pad.top + ratio * plotH;
      const val = max - ratio * span;
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(pad.left + plotW, y);
      ctx.stroke();
      const sym = getCurrencySymbol(this.currency);
      const label = this.masked ? '••••' : `${sym}${val.toFixed(val >= 1000 ? 0 : 2)}`;
      ctx.fillText(label, pad.left + plotW + 6, y + 4);
    }

    // Optional cost basis reference line (portfolio view)
    if (typeof this.costLine === 'number' && Number.isFinite(this.costLine)) {
      const cy = yFor(this.costLine);
      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = accentCol;
      ctx.beginPath();
      ctx.moveTo(pad.left, cy);
      ctx.lineTo(pad.left + plotW, cy);
      ctx.stroke();
      ctx.restore();
    }

    const first = this.points[0].close;
    const last = this.points[this.points.length - 1].close;
    const isUp = last >= first;
    const lineCol = isUp ? upCol : downCol;

    if (this.chartType === 'candles') {
      const candleW = Math.max(3, Math.min(12, (plotW / this.points.length) * 0.64));
      for (let i = 0; i < this.points.length; i += 1) {
        const p = this.points[i];
        const x = xFor(i);
        const yHigh = yFor(p.high);
        const yLow = yFor(p.low);
        const yOpen = yFor(p.open);
        const yClose = yFor(p.close);
        const barUp = p.close >= p.open;
        ctx.strokeStyle = barUp ? upCol : downCol;
        ctx.fillStyle = barUp ? upCol : downCol;

        ctx.beginPath();
        ctx.moveTo(x, yHigh);
        ctx.lineTo(x, yLow);
        ctx.stroke();

        const top = Math.min(yOpen, yClose);
        const h = Math.max(1.5, Math.abs(yClose - yOpen));
        ctx.fillRect(x - candleW / 2, top, candleW, h);
      }
    } else {
      // Area gradient fill + line
      const grad = ctx.createLinearGradient(0, pad.top, 0, pad.top + plotH);
      grad.addColorStop(0, isUp ? 'rgba(16, 185, 129, 0.28)' : 'rgba(239, 68, 68, 0.28)');
      grad.addColorStop(1, 'rgba(16, 185, 129, 0.0)');

      ctx.beginPath();
      this.points.forEach((p, i) => {
        const x = xFor(i);
        const y = yFor(p.close);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.lineTo(xFor(this.points.length - 1), pad.top + plotH);
      ctx.lineTo(xFor(0), pad.top + plotH);
      ctx.closePath();
      ctx.fillStyle = grad;
      ctx.fill();

      ctx.beginPath();
      this.points.forEach((p, i) => {
        const x = xFor(i);
        const y = yFor(p.close);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.strokeStyle = lineCol;
      ctx.lineWidth = 2.2;
      ctx.stroke();
    }

    // Bottom time labels
    ctx.fillStyle = textMuted;
    ctx.font = '11px Inter, sans-serif';
    const labelCount = Math.min(4, this.points.length);
    for (let i = 0; i < labelCount; i += 1) {
      const idx = Math.round((i / Math.max(1, labelCount - 1)) * (this.points.length - 1));
      const x = xFor(idx);
      const label =
        this.range === '1D'
          ? new Date(this.points[idx].timestamp).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
          : new Date(this.points[idx].timestamp).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
      ctx.textAlign = i === 0 ? 'left' : i === labelCount - 1 ? 'right' : 'center';
      ctx.fillText(label, x, height - 8);
    }

    // Hover crosshair
    if (this.hoverIndex >= 0 && this.hoverIndex < this.points.length) {
      const p = this.points[this.hoverIndex];
      const hx = xFor(this.hoverIndex);
      const hy = yFor(p.close);

      ctx.save();
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = textMuted;
      ctx.beginPath();
      ctx.moveTo(hx, pad.top);
      ctx.lineTo(hx, pad.top + plotH);
      ctx.stroke();
      ctx.restore();

      ctx.beginPath();
      ctx.arc(hx, hy, 4.5, 0, Math.PI * 2);
      ctx.fillStyle = lineCol;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();
    }
  }
}
