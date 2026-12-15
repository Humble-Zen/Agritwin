// Email + password accounts with server-side sessions.
//
// - Passwords are hashed with scrypt (built into Node) using a random salt per user.
// - A session is a random token in an HttpOnly cookie; only its SHA-256 is stored, so a database leak
//   cannot be used to sign in, and signing out (or changing the password) really revokes access.

import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { HttpError, newId, cleanString } from './logic.js';

const scrypt = promisify(crypto.scrypt);
const N = 16384;
const R = 8;
const P = 1;
const KEYLEN = 64;

export const COOKIE = 'agt_session';
export const MIN_PASSWORD = 8;
export const MAX_PASSWORD = 128;

// ---------------------------------------------------------------------------
// Passwords
// ---------------------------------------------------------------------------
export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(password, salt, KEYLEN, { N, r: R, p: P });
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export async function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, salt, hash] = parts;
  const expected = Buffer.from(hash, 'base64');
  const actual = await scrypt(password, Buffer.from(salt, 'base64'), expected.length, { N: +n, r: +r, p: +p });
  return crypto.timingSafeEqual(actual, expected);
}

// A throwaway hash so that "unknown email" costs the same time as "wrong password".
let dummyHash;
const getDummyHash = async () => (dummyHash ||= await hashPassword('not-a-real-password'));

export function checkPassword(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD) {
    throw new HttpError('invalid-argument', `Password must be at least ${MIN_PASSWORD} characters.`);
  }
  if (password.length > MAX_PASSWORD) {
    throw new HttpError('invalid-argument', `Password must be at most ${MAX_PASSWORD} characters.`);
  }
}

export function normalizeEmail(email) {
  const e = String(email || '').trim().toLowerCase();
  if (e.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) {
    throw new HttpError('invalid-argument', 'Please enter a valid email address.');
  }
  return e;
}

export const publicUser = (u) => ({ id: u._id, email: u.email, name: u.name });

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------
export async function registerUser({ db, config }, { name, email, password }) {
  if (!config.allowRegistration) throw new HttpError('permission-denied', 'Registration is closed on this server.');
  const mail = normalizeEmail(email);
  checkPassword(password);

  const user = {
    _id: newId(),
    email: mail,
    name: cleanString(name, 60) || mail.split('@')[0],
    passwordHash: await hashPassword(password),
    createdAt: Date.now(),
  };
  try {
    await db.users.insertOne(user);
  } catch (err) {
    if (err && err.code === 11000) throw new HttpError('already-exists', 'An account with this email already exists.');
    throw err;
  }
  return user;
}

export async function loginUser({ db }, { email, password }) {
  const bad = new HttpError('unauthenticated', 'Incorrect email or password.');
  let mail;
  try {
    mail = normalizeEmail(email);
  } catch {
    throw bad;
  }
  if (typeof password !== 'string' || password.length > MAX_PASSWORD) throw bad;

  const user = await db.users.findOne({ email: mail });
  const ok = await verifyPassword(password, user ? user.passwordHash : await getDummyHash());
  if (!user || !ok) throw bad;
  return user;
}

export async function changePassword({ db }, userId, { current, next }) {
  const user = await db.users.findOne({ _id: userId });
  if (!user || !(await verifyPassword(String(current || ''), user.passwordHash))) {
    throw new HttpError('invalid-argument', 'Your current password is incorrect.');
  }
  checkPassword(next);
  await db.users.updateOne({ _id: userId }, { $set: { passwordHash: await hashPassword(next) } });
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const DAY = 24 * 3600 * 1000;

export async function createSession({ db, config }, userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  await db.sessions.insertOne({
    _id: sha(token),
    userId,
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + config.sessionDays * DAY),
  });
  return token;
}

/** Returns the signed-in user for a session token, or null. Extends the session while it is in use. */
export async function getSessionUser({ db, config }, token) {
  if (!token || token.length > 100) return null;
  const session = await db.sessions.findOne({ _id: sha(token) });
  if (!session || session.expiresAt <= new Date()) return null;

  const user = await db.users.findOne({ _id: session.userId }, { projection: { email: 1, name: 1 } });
  if (!user) return null;

  // sliding expiry, written at most once a day
  if (session.expiresAt.getTime() - Date.now() < (config.sessionDays - 1) * DAY) {
    await db.sessions.updateOne({ _id: session._id }, { $set: { expiresAt: new Date(Date.now() + config.sessionDays * DAY) } });
  }
  return publicUser(user);
}

export const destroySession = ({ db }, token) => db.sessions.deleteOne({ _id: sha(token || '') });

/** Signs a user out everywhere except (optionally) the session that is making the request. */
export const destroyOtherSessions = ({ db }, userId, keepToken) =>
  db.sessions.deleteMany({ userId, _id: { $ne: sha(keepToken || '') } });

// ---------------------------------------------------------------------------
// Cookies
// ---------------------------------------------------------------------------
export function parseCookies(header = '') {
  const out = {};
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    try {
      out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    } catch { /* ignore malformed cookie */ }
  }
  return out;
}

export function sessionCookie(token, config) {
  const maxAge = token ? config.sessionDays * 24 * 3600 : 0;
  return [
    `${COOKIE}=${token || ''}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
    config.production ? 'Secure' : '',
  ].filter(Boolean).join('; ');
}

// ---------------------------------------------------------------------------
// Rate limiting (in memory; fine for a single server instance)
// ---------------------------------------------------------------------------
export function rateLimit({ windowMs, max, key = (req) => req.ip, message = 'Too many requests. Please slow down.' }) {
  const hits = new Map(); // key -> { count, resetAt }
  setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
  }, Math.min(windowMs, 60_000)).unref();

  return (req, res, next) => {
    const now = Date.now();
    const k = key(req);
    let h = hits.get(k);
    if (!h || h.resetAt <= now) {
      h = { count: 0, resetAt: now + windowMs };
      hits.set(k, h);
    }
    h.count++;
    if (h.count > max) {
      res.set('Retry-After', String(Math.ceil((h.resetAt - now) / 1000)));
      return res.status(429).json({ error: { code: 'resource-exhausted', message } });
    }
    next();
  };
}
