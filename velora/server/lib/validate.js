'use strict';
const crypto = require('node:crypto');
const { bad } = require('./http');

const str = (v, { min = 0, max = 500, field = 'value', required = true } = {}) => {
  if (v === undefined || v === null || v === '') {
    if (required) throw bad(`${field} is required`);
    return '';
  }
  if (typeof v !== 'string') throw bad(`${field} must be text`);
  const s = v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim();
  if (required && s.length < Math.max(min, 1)) throw bad(`${field} is required`);
  if (s.length < min) throw bad(`${field} is too short`);
  if (s.length > max) throw bad(`${field} is too long`);
  return s;
};

const int = (v, { min = -Infinity, max = Infinity, field = 'value' } = {}) => {
  const n = typeof v === 'string' && /^-?\d+$/.test(v) ? Number(v) : v;
  if (!Number.isInteger(n) || n < min || n > max) throw bad(`${field} must be a whole number between ${min} and ${max}`);
  return n;
};

/** Bangladeshi mobile -> canonical 01XXXXXXXXX */
function phone(v, field = 'Mobile number') {
  const raw = str(v, { field, max: 20 }).replace(/[\s-]/g, '');
  const m = /^(?:\+?88)?(01[3-9]\d{8})$/.exec(raw);
  if (!m) throw bad('Enter a valid Bangladeshi mobile number (01XXXXXXXXX).');
  return m[1];
}

function email(v) {
  const s = str(v, { field: 'Email', max: 120, required: false });
  if (!s) return '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) throw bad('Enter a valid email address.');
  return s.toLowerCase();
}

const randomToken = (bytes = 24) => crypto.randomBytes(bytes).toString('base64url');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

module.exports = { str, int, phone, email, randomToken, sha256, safeEqual };
