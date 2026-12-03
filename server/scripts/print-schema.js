'use strict';
// Writes db/schema.postgres.sql - the same schema the app creates automatically, for pasting into Neon's SQL Editor.
process.env.DB_FILE = ':memory:';
delete process.env.DATABASE_URL;
const fs = require('node:fs');
const path = require('node:path');
const { schemaFor } = require('../db');
const out = path.resolve(__dirname, '..', '..', 'db', 'schema.postgres.sql');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, '-- Velora database schema for PostgreSQL (Neon).\n-- Optional: the app creates these tables itself on first start. Safe to run more than once.\n' + schemaFor(true));
console.log('Wrote ' + out);
process.exit(0);
