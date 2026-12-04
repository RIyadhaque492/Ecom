'use strict';
// Vercel entry point: every request (pages, assets, /api/*) is routed here by vercel.json,
// so the same server code, admin login gate and security headers apply as when running locally.
const server = require('../server/index.js');

module.exports = async (req, res) => {
  try { await server.ready; } catch (e) {
    console.error('Database not ready:', e.message);
    res.statusCode = 500; res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    return res.end('Shop is temporarily unavailable (database connection failed). Check DATABASE_URL.');
  }
  server.emit('request', req, res);
};
