/**
 * Ticker parsing and per-provider symbol mapping.
 *
 * The app uses Yahoo-style tickers everywhere (AAPL, BRK.B, 7203.T, SAP.DE, SHEL.L).
 * A known exchange suffix marks a non-US listing; anything else is treated as a US ticker.
 */

// Yahoo suffix -> region, native currency, EODHD exchange code
const EXCHANGES = {
  T: { region: 'JP', currency: 'JPY', eodhd: 'TSE' },
  DE: { region: 'EU', currency: 'EUR', eodhd: 'XETRA' },
  F: { region: 'EU', currency: 'EUR', eodhd: 'F' },
  PA: { region: 'EU', currency: 'EUR', eodhd: 'PA' },
  AS: { region: 'EU', currency: 'EUR', eodhd: 'AS' },
  BR: { region: 'EU', currency: 'EUR', eodhd: 'BR' },
  MC: { region: 'EU', currency: 'EUR', eodhd: 'MC' },
  MI: { region: 'EU', currency: 'EUR', eodhd: 'MI' },
  LS: { region: 'EU', currency: 'EUR', eodhd: 'LS' },
  HE: { region: 'EU', currency: 'EUR', eodhd: 'HE' },
  VI: { region: 'EU', currency: 'EUR', eodhd: 'VI' },
  IR: { region: 'EU', currency: 'EUR', eodhd: 'IR' },
  L: { region: 'EU', currency: 'GBp', eodhd: 'LSE' },
  SW: { region: 'EU', currency: 'CHF', eodhd: 'SW' },
  ST: { region: 'EU', currency: 'SEK', eodhd: 'ST' },
  OL: { region: 'EU', currency: 'NOK', eodhd: 'OL' },
  CO: { region: 'EU', currency: 'DKK', eodhd: 'CO' }
};

// Fallback FX rates: units of currency per 1 USD.
export const DEFAULT_RATES_PER_USD = {
  USD: 1,
  EUR: 0.9245,
  JPY: 155,
  GBP: 0.79,
  CHF: 0.88,
  SEK: 10.5,
  NOK: 10.8,
  DKK: 6.9
};

export function parseSymbol(symbol) {
  const clean = String(symbol || '').toUpperCase();
  const match = clean.match(/^(.+)\.([A-Z]{1,2})$/);
  const exchange = match ? EXCHANGES[match[2]] : null;

  if (exchange) {
    const base = match[1];
    return {
      symbol: clean,
      base,
      region: exchange.region,
      currency: exchange.currency,
      eodhd: `${base}.${exchange.eodhd}`,
      twelveData: null // Twelve Data's free plan only covers US listings
    };
  }

  return {
    symbol: clean,
    base: clean,
    region: 'US',
    currency: 'USD',
    eodhd: `${clean.replace(/\./g, '-')}.US`,
    twelveData: clean
  };
}

/**
 * Normalizes a currency reported by a provider.
 * London prices are often quoted in pence (GBp / GBX); those are scaled to GBP.
 * Currencies we have no FX rate for come back as null.
 */
export function normalizeNativeCurrency(raw) {
  const value = String(raw || '').trim();
  if (value === 'GBp' || value.toUpperCase() === 'GBX') {
    return { currency: 'GBP', scale: 0.01 };
  }
  const upper = value.toUpperCase();
  if (DEFAULT_RATES_PER_USD[upper]) {
    return { currency: upper, scale: 1 };
  }
  return null;
}
