'use strict';
const crypto = require('node:crypto');
const config = require('../config');
const db = require('../db');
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

async function upsertAdmin(email, password) {
  email = email.toLowerCase();
  await db.run('INSERT INTO admins (email,pass_hash,created_at) VALUES ($1,$2,$3) ON CONFLICT (email) DO UPDATE SET pass_hash = excluded.pass_hash',
    [email, hashPassword(password), db.now()]);
  await db.run('DELETE FROM sessions WHERE admin_id = (SELECT id FROM admins WHERE email = $1)', [email]);
}

/** Creates the first admin on first start. Prints a generated password once if none was configured. */
async function ensureAdmin() {
  if ((await db.one('SELECT COUNT(*) AS n FROM admins')).n > 0) return;
  let pw = config.admin.password, generated = false;
  if (!pw) { pw = crypto.randomBytes(9).toString('base64url'); generated = true; }
  await upsertAdmin(config.admin.email, pw);
  console.log('\n  First run: admin account created');
  console.log(`    email:    ${config.admin.email}`);
  console.log(generated ? `    password: ${pw}   (shown once - change it with: npm run admin:set -- <email> <password>)\n` : '    password: (from ADMIN_PASSWORD)\n');
}

async function login(req, res, email, password) {
  const admin = await db.one('SELECT * FROM admins WHERE email = $1', [String(email).toLowerCase()]);
  // Always run scrypt so response time doesn't reveal whether the email exists.
  const ok = verifyPassword(String(password), admin ? admin.pass_hash : 'scrypt$00$' + '00'.repeat(64));
  if (!admin || !ok) return null;
  const token = randomToken(32);
  await db.run('INSERT INTO sessions (token_hash,admin_id,expires_at,created_at) VALUES ($1,$2,$3,$4)', [sha256(token), admin.id, db.now() + SESSION_MS, db.now()]);
  addCookie(res, cookieHeader(req, COOKIE, token, { maxAge: SESSION_MS / 1000, sameSite: 'Strict' }));
  return { id: admin.id, email: admin.email };
}

async function currentAdmin(req) {
  const token = parseCookies(req)[COOKIE];
  if (!token) return null;
  const row = await db.one('SELECT a.id, a.email, s.expires_at FROM sessions s JOIN admins a ON a.id = s.admin_id WHERE s.token_hash = $1', [sha256(token)]);
  if (!row || row.expires_at < db.now()) return null;
  return { id: row.id, email: row.email };
}
async function requireAdmin(req) {
  const a = await currentAdmin(req);
  if (!a) throw new HttpError(401, 'Please sign in');
  return a;
}
async function logout(req, res) {
  const token = parseCookies(req)[COOKIE];
  if (token) await db.run('DELETE FROM sessions WHERE token_hash = $1', [sha256(token)]);
  addCookie(res, cookieHeader(req, COOKIE, '', { maxAge: 0, sameSite: 'Strict' }));
}
setInterval(() => { db.run('DELETE FROM sessions WHERE expires_at < $1', [db.now()]).catch(() => {}); }, 3600_000).unref();

module.exports = { ensureAdmin, upsertAdmin, login, logout, currentAdmin, requireAdmin };
