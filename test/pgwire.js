'use strict';
/**
 * TEST-ONLY minimal PostgreSQL client with the same surface as the `pg` package (Pool / connect / query / release).
 * Exists so the test-suite can run the app against a real PostgreSQL server in environments where `pg` can't be installed.
 * Supports trust / cleartext / SCRAM-less local auth only, no TLS. Production uses the real `pg` driver.
 */
const net = require('node:net');
const { EventEmitter } = require('node:events');

const NUM = new Set([20, 21, 23, 700, 701, 1700]);
const conv = (oid, v) => (v === null ? null : NUM.has(oid) ? Number(v) : oid === 16 ? v === 't' : oid === 114 || oid === 3802 ? JSON.parse(v) : v);

function parseUrl(u) {
  const x = new URL(u);
  return { host: x.hostname, port: Number(x.port) || 5432, user: decodeURIComponent(x.username), database: x.pathname.slice(1), password: decodeURIComponent(x.password || '') };
}
const i32 = (n) => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };
const i16 = (n) => { const b = Buffer.alloc(2); b.writeInt16BE(n); return b; };
const cstr = (s) => Buffer.concat([Buffer.from(s, 'utf8'), Buffer.from([0])]);
const msg = (type, body) => Buffer.concat([Buffer.from(type), i32(body.length + 4), body]);

class Conn {
  constructor(cfg) { this.cfg = cfg; this.buf = Buffer.alloc(0); this.waiter = null; this.queue = Promise.resolve(); }
  connect() {
    return new Promise((resolve, reject) => {
      this.sock = net.connect(this.cfg.port, this.cfg.host);
      this.sock.on('error', (e) => { if (this.waiter) this.waiter.reject(e); else reject(e); });
      this.sock.on('data', (d) => { this.buf = Buffer.concat([this.buf, d]); this._pump(); });
      this.sock.on('connect', async () => {
        const params = Buffer.concat([cstr('user'), cstr(this.cfg.user), cstr('database'), cstr(this.cfg.database), Buffer.from([0])]);
        this.sock.write(Buffer.concat([i32(params.length + 8), i32(196608), params]));
        try { await this._until(() => {}); resolve(this); } catch (e) { reject(e); }
      });
    });
  }
  _pump() { if (this.waiter) this.waiter.run(); }
  _next() {
    if (this.buf.length < 5) return null;
    const len = this.buf.readInt32BE(1);
    if (this.buf.length < 1 + len) return null;
    const m = { t: String.fromCharCode(this.buf[0]), b: this.buf.subarray(5, 1 + len) };
    this.buf = this.buf.subarray(1 + len);
    return m;
  }
  /** Reads messages until ReadyForQuery, handing each to onMsg. */
  _until(onMsg) {
    return new Promise((resolve, reject) => {
      const w = { reject, run: () => { let m; while ((m = this._next())) {
        try { if (m.t === 'R') { const a = m.b.readInt32BE(0); if (a !== 0) throw new Error('pgwire test driver supports trust auth only (got auth code ' + a + ')'); } else onMsg(m); } catch (e) { this.waiter = null; return reject(e); }
        if (m.t === 'Z') { this.waiter = null; return resolve(); } } } };
      this.waiter = w; w.run();
    });
  }
  query(text, params) {
    const p = this.queue.then(() => this._query(text, params));
    this.queue = p.catch(() => {});
    return p;
  }
  async _query(text, params) {
    const res = { rows: [], rowCount: 0 }; let fields = null, err = null;
    const onMsg = (m) => {
      if (m.t === 'T') {
        const n = m.b.readInt16BE(0); fields = []; let o = 2;
        for (let i = 0; i < n; i++) { const e = m.b.indexOf(0, o); const name = m.b.toString('utf8', o, e); o = e + 1; fields.push({ name, oid: m.b.readInt32BE(o + 6) }); o += 18; }
      } else if (m.t === 'D') {
        const n = m.b.readInt16BE(0); let o = 2; const row = {};
        for (let i = 0; i < n; i++) { const l = m.b.readInt32BE(o); o += 4; let v = null; if (l >= 0) { v = m.b.toString('utf8', o, o + l); o += l; } row[fields[i].name] = conv(fields[i].oid, v); }
        res.rows.push(row);
      } else if (m.t === 'C') { const tag = m.b.toString('utf8', 0, m.b.length - 1).split(' '); const n = Number(tag[tag.length - 1]); res.rowCount = Number.isNaN(n) ? 0 : n; }
      else if (m.t === 'E') {
        const f = {}; let o = 0; while (m.b[o] !== 0) { const k = String.fromCharCode(m.b[o]); const e = m.b.indexOf(0, o + 1); f[k] = m.b.toString('utf8', o + 1, e); o = e + 1; }
        err = Object.assign(new Error(f.M), { code: f.C, detail: f.D });
      }
    };
    if (!params || params.length === 0) {
      this.sock.write(msg('Q', cstr(text)));
    } else {
      const bind = [cstr(''), cstr(''), i16(0), i16(params.length)];
      for (const v of params) {
        if (v === null || v === undefined) bind.push(i32(-1));
        else { const b = Buffer.from(typeof v === 'boolean' ? (v ? 'true' : 'false') : String(v), 'utf8'); bind.push(i32(b.length), b); }
      }
      bind.push(i16(0));
      this.sock.write(Buffer.concat([
        msg('P', Buffer.concat([cstr(''), cstr(text), i16(0)])), msg('B', Buffer.concat(bind)),
        msg('D', Buffer.concat([Buffer.from('P'), cstr('')])), msg('E', Buffer.concat([cstr(''), i32(0)])), msg('S', Buffer.alloc(0))
      ]));
    }
    await this._until(onMsg);
    if (err) throw err;
    return res;
  }
  end() { this.sock.end(); }
}

class Pool extends EventEmitter {
  constructor(opts) { super(); this.cfg = parseUrl(opts.connectionString); this.max = opts.max || 10; this.idle = []; this.total = 0; this.waiters = []; }
  async connect() {
    let c = this.idle.pop();
    if (!c && this.total < this.max) { this.total++; try { c = await new Conn(this.cfg).connect(); } catch (e) { this.total--; throw e; } }
    if (!c) c = await new Promise((r) => this.waiters.push(r));
    const pool = this;
    return { query: (t, p) => c.query(t, p), release(bad) { if (bad) { c.end(); pool.total--; return; } const w = pool.waiters.shift(); if (w) w(c); else pool.idle.push(c); } };
  }
  async query(t, p) { const c = await this.connect(); try { return await c.query(t, p); } finally { c.release(); } }
  async end() { for (const c of this.idle) c.end(); this.idle = []; }
}

module.exports = { Pool, types: { setTypeParser() {} } };
