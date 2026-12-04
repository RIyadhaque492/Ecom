'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const config = require('./config');
const db = require('./db');
const auth = require('./lib/auth');
const { HttpError, Router, sendJson, isHttps } = require('./lib/http');

const storeRoutes = require('./routes/store');
const adminRoutes = require('./routes/admin');
const router = new Router();
router.routes = [...storeRoutes.routes, ...adminRoutes.routes];

// Schema + seed data + first admin; the server only starts listening once this is done.
const ready = db.init().then(() => auth.ensureAdmin());

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.xml': 'application/xml', '.txt': 'text/plain; charset=utf-8', '.woff2': 'font/woff2'
};

function securityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (isHttps(res.req)) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
}

/** Block cross-site state-changing calls. Gateway callbacks are exempt: they carry no cookies we trust and are re-verified server-side. */
function sameOriginOrExempt(req, pathname) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return true;
  if (pathname.startsWith('/api/payments/sslcommerz/') || pathname.startsWith('/api/webhooks/')) return true;
  const origin = req.headers.origin;
  if (!origin) return true; // non-browser client (curl, courier); browsers always send Origin on POST
  try {
    const o = new URL(origin).host;
    // Origin is set by the browser and can't be forged by a web page. Accept our own host as seen directly, via a proxy, or as configured.
    const mine = [req.headers.host, String(req.headers['x-forwarded-host'] || '').split(',')[0].trim(), config.baseUrl && new URL(config.baseUrl).host];
    return mine.filter(Boolean).includes(o);
  } catch (_) { return false; }
}

async function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.resolve(config.publicDir, '.' + rel);
  if (!file.startsWith(config.publicDir + path.sep)) return notFound(res);
  const segs = path.relative(config.publicDir, file).split(path.sep);
  if (segs.some((s) => s.startsWith('.'))) return notFound(res);

  // The admin UI is only served to a signed-in admin (login page and its assets excepted).
  if (segs[0] === 'admin' && segs[1] !== 'login.html' && !(await auth.currentAdmin(req))) {
    res.writeHead(302, { Location: '/admin/login.html' }); return res.end();
  }
  let st;
  try { st = fs.statSync(file); } catch (_) { return notFound(res); }
  if (st.isDirectory()) { res.writeHead(302, { Location: pathname.replace(/\/?$/, '/') }); return res.end(); }
  const ext = path.extname(file).toLowerCase();
  const html = ext === '.html';
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream', 'Content-Length': st.size,
    'Cache-Control': html || segs[0] === 'admin' || ['.js', '.css'].includes(ext) ? 'no-cache' : 'public, max-age=86400'
  });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}
function notFound(res) {
  const f = path.join(config.publicDir, '404.html');
  res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(fs.existsSync(f) ? fs.readFileSync(f) : 'Not found');
}

const server = http.createServer(async (req, res) => {
  securityHeaders(res);
  const url = new URL(req.url, 'http://x');
  const pathname = url.pathname;
  try {
    const isApi = pathname.startsWith('/api/') || pathname.startsWith('/pay/');
    if (!isApi) {
      if (!['GET', 'HEAD'].includes(req.method)) throw new HttpError(405, 'Method not allowed');
      return await serveStatic(req, res, pathname);
    }
    if (!sameOriginOrExempt(req, pathname)) throw new HttpError(403, 'Cross-site request blocked');
    const m = router.match(req.method, pathname);
    if (!m) throw new HttpError(404, 'Not found');
    if (m.methodNotAllowed) throw new HttpError(405, 'Method not allowed');
    await m.handler({ req, res, url, query: url.searchParams, params: m.params });
  } catch (e) {
    if (res.headersSent) return res.end();
    const status = e instanceof HttpError ? e.status : 500;
    if (status === 500) console.error(`[${new Date().toISOString()}] ${req.method} ${pathname}`, e);
    const wantsHtml = pathname.startsWith('/pay/');
    if (wantsHtml) { res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end(status === 500 ? 'Something went wrong' : e.message); }
    sendJson(res, status, { error: status === 500 ? 'Something went wrong on our side. Please try again.' : e.message, ...(e.extra || {}) });
  }
});

server.requestTimeout = 30_000;
server.headersTimeout = 15_000;
if (require.main === module) {
  ready.then(() => {
    server.listen(config.port, () => {
      console.log(`Velora running on http://localhost:${config.port}   (admin: /admin/login.html)   database: ${db.isPg ? 'PostgreSQL' : 'SQLite'}`);
      if (config.prod && !config.baseUrl) console.warn('  [!] BASE_URL is not set - payment gateway callbacks need your public address.');
    });
  }, (e) => { console.error('Could not start: database error:', e.message); process.exit(1); });
}
server.ready = ready;
module.exports = server;
