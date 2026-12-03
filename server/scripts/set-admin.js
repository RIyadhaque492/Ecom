'use strict';
// Usage: npm run admin:set -- you@example.com 'a-long-password'
const db = require('../db');
const auth = require('../lib/auth');
const [email, password] = process.argv.slice(2);
if (!email || !password || password.length < 10) {
  console.error('Usage: npm run admin:set -- <email> <password (10+ characters)>');
  process.exit(1);
}
(async () => {
  await db.init();
  await auth.upsertAdmin(email, password);
  console.log(`Admin ${email.toLowerCase()} saved. Existing sessions were signed out.`);
  await db.close();
})().catch((e) => { console.error(e.message); process.exit(1); });
