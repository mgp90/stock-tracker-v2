import { createSampleState, sanitizeState } from '../public/js/store.js';

export const SESSION_COOKIE = 'pulsefolio_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const KV_DB_KEY = 'pulsefolio_db';

export function normalizeEmail(raw) {
  return String(raw || '').trim().toLowerCase();
}

export function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function bytesToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function hexToBytes(hex) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.slice(i, i + 2), 16);
  }
  return bytes;
}

async function derivePbkdf2Hex(password, saltHex) {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    enc.encode(String(password)),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: hexToBytes(saltHex),
      iterations: 100000,
      hash: 'SHA-256'
    },
    keyMaterial,
    256
  );
  return bytesToHex(new Uint8Array(bits));
}

export async function hashPassword(password) {
  const saltBytes = crypto.getRandomValues(new Uint8Array(16));
  const salt = bytesToHex(saltBytes);
  const derived = await derivePbkdf2Hex(password, salt);
  return `${salt}:${derived}`;
}

export async function verifyPassword(password, storedHash) {
  if (!storedHash || typeof storedHash !== 'string' || !storedHash.includes(':')) {
    return false;
  }
  const [salt, keyHex] = storedHash.split(':');
  if (!salt || !keyHex) return false;
  const derivedHex = await derivePbkdf2Hex(password, salt);
  if (keyHex.length !== derivedHex.length) return false;

  // Comparación en tiempo constante
  let diff = 0;
  for (let i = 0; i < keyHex.length; i++) {
    diff |= keyHex.charCodeAt(i) ^ derivedHex.charCodeAt(i);
  }
  return diff === 0;
}

export function parseCookies(cookieHeader = '') {
  const out = {};
  for (const part of String(cookieHeader || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

export function buildSessionCookie(token, maxAgeSeconds = Math.floor(SESSION_TTL_MS / 1000)) {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}`;
}

export function buildClearSessionCookie() {
  return `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
}

function emptyPortfolioState() {
  return {
    holdings: [],
    watchlist: ['AAPL', 'SPY'],
    transactions: [],
    alerts: [],
    settings: {
      theme: 'dark',
      feedMode: 'auto',
      autoRefresh: true,
      privacyMasked: false
    }
  };
}

export function createAuthStore(kv) {
  let db = null;

  async function ensureLoaded() {
    if (db) return db;
    if (!kv) {
      throw new Error('Cloudflare KV binding (STOCK_KV) is not configured.');
    }

    const parsed = await kv.get(KV_DB_KEY, 'json');
    if (parsed && typeof parsed === 'object') {
      db = {
        users: Array.isArray(parsed.users) ? parsed.users : [],
        sessions: parsed.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {},
        portfolios: parsed.portfolios && typeof parsed.portfolios === 'object' ? parsed.portfolios : {}
      };
    } else {
      const demoId = 'usr-demo';
      db = {
        users: [
          {
            id: demoId,
            name: 'Demo Investor',
            email: 'demo@pulsefolio.app',
            passwordHash: await hashPassword('demo1234'),
            createdAt: new Date().toISOString()
          }
        ],
        sessions: {},
        portfolios: {
          [demoId]: createSampleState()
        }
      };
      await persist();
    }
    return db;
  }

  async function persist() {
    await kv.put(KV_DB_KEY, JSON.stringify(db));
  }

  function toPublicUser(user) {
    if (!user) return null;
    return {
      id: user.id,
      name: user.name,
      email: user.email,
      createdAt: user.createdAt
    };
  }

  async function issueSession(userId) {
    await ensureLoaded();
    const token = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
    db.sessions[token] = {
      userId,
      expiresAt: Date.now() + SESSION_TTL_MS
    };
    await persist();
    return token;
  }

  async function signup({ name, email, password, includeSample = true }) {
    await ensureLoaded();
    const cleanName = String(name || '').trim();
    const cleanEmail = normalizeEmail(email);
    const pwd = String(password || '');

    if (cleanName.length < 2) {
      const err = new Error('Please enter your name (at least 2 characters).');
      err.statusCode = 400;
      throw err;
    }
    if (!isValidEmail(cleanEmail)) {
      const err = new Error('Please enter a valid email address.');
      err.statusCode = 400;
      throw err;
    }
    if (pwd.length < 6) {
      const err = new Error('Password must be at least 6 characters.');
      err.statusCode = 400;
      throw err;
    }
    if (db.users.some((u) => u.email === cleanEmail)) {
      const err = new Error('An account with this email already exists.');
      err.statusCode = 409;
      throw err;
    }

    const user = {
      id: `usr-${crypto.randomUUID()}`,
      name: cleanName.slice(0, 60),
      email: cleanEmail,
      passwordHash: await hashPassword(pwd),
      createdAt: new Date().toISOString()
    };

    db.users.push(user);
    db.portfolios[user.id] = includeSample ? createSampleState() : emptyPortfolioState();
    const token = await issueSession(user.id);
    return { user: toPublicUser(user), token };
  }

  async function login({ email, password }) {
    await ensureLoaded();
    const cleanEmail = normalizeEmail(email);
    const pwd = String(password || '');
    const user = db.users.find((u) => u.email === cleanEmail);
    if (!user || !(await verifyPassword(pwd, user.passwordHash))) {
      const err = new Error('Invalid email or password.');
      err.statusCode = 401;
      throw err;
    }
    const token = await issueSession(user.id);
    return { user: toPublicUser(user), token };
  }

  async function getSessionUser(token) {
    if (!token) return null;
    await ensureLoaded();
    const session = db.sessions[token];
    if (!session) return null;
    if (session.expiresAt <= Date.now()) {
      delete db.sessions[token];
      await persist();
      return null;
    }
    const user = db.users.find((u) => u.id === session.userId);
    return toPublicUser(user);
  }

  async function logout(token) {
    if (!token) return;
    await ensureLoaded();
    if (db.sessions[token]) {
      delete db.sessions[token];
      await persist();
    }
  }

  async function getPortfolio(userId) {
    await ensureLoaded();
    const stored = db.portfolios[userId];
    return stored ? sanitizeState(stored) : emptyPortfolioState();
  }

  async function savePortfolio(userId, nextState) {
    await ensureLoaded();
    const sanitized = sanitizeState(nextState);
    db.portfolios[userId] = sanitized;
    await persist();
    return sanitized;
  }

  return {
    signup,
    login,
    getSessionUser,
    logout,
    getPortfolio,
    savePortfolio
  };
}