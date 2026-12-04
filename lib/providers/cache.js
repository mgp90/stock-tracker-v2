/**
 * Two-level cache (isolate memory + optional Cloudflare KV) and per-provider quota tracking.
 *
 * Memory alone is not enough on Workers: every isolate has its own memory, so KV is the
 * cache shared between them. KV writes are limited on the free Workers plan
 * (1,000/day), so only provider responses that cost quota are persisted to KV.
 * All KV errors are swallowed: the cache is an optimization, never a hard dependency.
 */

const KV_PREFIX = 'mkt:';

function utcDay(nowMs) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function createMarketCache(kv = null, now = () => Date.now()) {
  const memory = new Map();
  const minuteWindows = new Map();

  async function get(key) {
    const hit = memory.get(key);
    if (hit && hit.expiresAt > now()) return hit.value;
    if (!kv) return null;
    try {
      const stored = await kv.get(KV_PREFIX + key, 'json');
      if (stored && stored.expiresAt > now()) {
        memory.set(key, stored);
        return stored.value;
      }
    } catch {
      // ignore KV read errors
    }
    return null;
  }

  async function set(key, value, ttlMs, { persist = true } = {}) {
    const entry = { value, expiresAt: now() + ttlMs };
    memory.set(key, entry);
    if (!kv || !persist) return;
    try {
      // KV requires expirationTtl >= 60 seconds
      await kv.put(KV_PREFIX + key, JSON.stringify(entry), {
        expirationTtl: Math.max(60, Math.ceil(ttlMs / 1000))
      });
    } catch {
      // ignore KV write errors (e.g. daily write limit reached)
    }
  }

  /**
   * Reserves up to `units` of a provider's quota and returns how many were granted (0..units).
   * The per-minute window is per isolate; the daily counter is shared through KV.
   * Both are approximate (no atomic increments in KV), so limits should leave some headroom.
   */
  async function reserve(provider, units, { perMinute, perDay }) {
    const t = now();
    const minuteKey = provider;
    let win = minuteWindows.get(minuteKey);
    if (!win || t - win.start >= 60_000) {
      win = { start: t, used: 0 };
      minuteWindows.set(minuteKey, win);
    }

    const dayKey = `quota:${provider}:${utcDay(t)}`;
    let usedToday = memory.get(dayKey)?.value || 0;
    if (kv) {
      try {
        const stored = Number(await kv.get(KV_PREFIX + dayKey));
        if (Number.isFinite(stored) && stored > usedToday) usedToday = stored;
      } catch {
        // ignore
      }
    }

    const granted = Math.max(0, Math.min(units, perMinute - win.used, perDay - usedToday));
    if (granted === 0) return 0;

    win.used += granted;
    const nextUsed = usedToday + granted;
    memory.set(dayKey, { value: nextUsed, expiresAt: t + 2 * 24 * 60 * 60 * 1000 });
    if (kv) {
      try {
        await kv.put(KV_PREFIX + dayKey, String(nextUsed), { expirationTtl: 2 * 24 * 60 * 60 });
      } catch {
        // ignore
      }
    }
    return granted;
  }

  return { get, set, reserve };
}
