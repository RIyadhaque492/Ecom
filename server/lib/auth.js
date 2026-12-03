'use strict';
const crypto = require('node:crypto');
const config = require('../config');
const { db, now } = require('../db');
const { HttpError, parseCookies, cookieHeader, addCookie } = require('./http');
const { randomToken, sha256 } = require('./validate');

const SESSION_MS = 12 * 60 * 60 * 1000;
const COOKIE = 'vadmin';

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}
function verifyPassword(password, stored) {
  const [alg, saltHex, hashHex] = String(stored).split('$');
  if (alg !== 'scrypt') return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), expected.length, { N: 16384, r: 8, p: 1 });
  return crypto.timingSafeEqual(actual, expected);
}

function upsertAdmin(email, password) {
  const hash = hashPassword(password);
  db.prepare('INSERT INTO admins (email,pass_hash,created_at) VALUES (?,?,?) ON CONFLICT(email) DO UPDATE SET pass_hash = excluded.pass_hash')
    .run(email.toLowerCase(), hash, now());
  db.prepare('DELETE FROM sessions WHERE admin_id = (SELECT id FROM admins WHERE email = ?)').run(email.toLowerCase());
}

/** Creates the first admin on first start. Prints a generated password once if none was configured. */
function ensureAdmin() {
  if (db.prepare('SELECT COUNT(*) AS n FROM admins').get().n > 0) return;
  let pw = config.admin.password, generated = false;
  if (!pw) { pw = crypto.randomBytes(9).toString('base64url'); generated = true; }
  upsertAdmin(config.admin.email, pw);
  console.log('\n  First run: admin account created');
  console.log(`    email:    ${config.admin.email}`);
  console.log(generated ? `    password: ${pw}   (shown once - change it with: npm run admin:set -- <email> <password>)\n` : '    password: (from ADMIN_PASSWORD)\n');
}

function login(res, email, password) {
  const admin = db.prepare('SELECT * FROM admins WHERE email = ?').get(String(email).toLowerCase());
  // Always run scrypt so response time doesn't reveal whether the email exists.
  const ok = verifyPassword(String(password), admin ? admin.pass_hash : 'scrypt$00$' + '00'.repeat(64));
  if (!admin || !ok) return null;
  const token = randomToken(32);
  db.prepare('INSERT INTO sessions (token_hash,admin_id,expires_at,created_at) VALUES (?,?,?,?)').run(sha256(token), admin.id, now() + SESSION_MS, now());
  addCookie(res, cookieHeader(COOKIE, token, { maxAge: SESSION_MS / 1000, sameSite: 'Strict' }));
  return { id: admin.id, email: admin.email };
}

function currentAdmin(req) {
  const token = parseCookies(req)[COOKIE];
  if (!token) return null;
  const row = db.prepare('SELECT a.id, a.email, s.expires_at FROM sessions s JOIN admins a ON a.id = s.admin_id WHERE s.token_hash = ?').get(sha256(token));
  if (!row || row.expires_at < now()) return null;
  return { id: row.id, email: row.email };
}
function requireAdmin(req) {
  const a = currentAdmin(req);
  if (!a) throw new HttpError(401, 'Please sign in');
  return a;
}
function logout(req, res) {
  const token = parseCookies(req)[COOKIE];
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
  addCookie(res, cookieHeader(COOKIE, '', { maxAge: 0, sameSite: 'Strict' }));
}
setInterval(() => { try { db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now()); } catch (_) {} }, 3600_000).unref();

module.exports = { ensureAdmin, upsertAdmin, login, logout, currentAdmin, requireAdmin };
