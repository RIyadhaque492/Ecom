# Velora — storefront + backend

Static storefront (`public/`) served by a small Node server (`server/`).
Database: **PostgreSQL / Neon** (set `DATABASE_URL`) or a local **SQLite** file (default, no setup).

## Use Neon (PostgreSQL)
1. Create a project at neon.tech. In the dashboard click **Connect**, tick **Connection pooling**, and copy the connection string.
2. `npm install` (installs the `pg` driver).
3. Put the string in `.env` as `DATABASE_URL=...` (see `.env.example`), or set it as an environment variable on your host.
4. `npm start`. On first start the app creates all tables, the product catalogue, couriers, sample coupons and the admin account in Neon by itself.
   Prefer to do it by hand? Paste `db/schema.postgres.sql` into Neon's **SQL Editor** and run it (safe to run again).

Without `DATABASE_URL` it uses SQLite (`data/velora.db`), which needs a host with a persistent disk.

## Run
```
npm install                     # only needed for Neon/PostgreSQL
npm start                       # http://localhost:3000
npm run dev                     # same, with the fake card page enabled for testing
npm test                        # 10 end-to-end API tests (SQLite)
npm run test:pg                 # same tests against a real PostgreSQL (set TEST_DATABASE_URL)
npm run db:schema               # regenerate db/schema.postgres.sql
npm run admin:set -- you@x.com 'a-long-password'
```
First start creates the admin (email/password from `ADMIN_EMAIL` / `ADMIN_PASSWORD`, or a random password printed once). Admin: `/admin/login.html`.
Copy `.env.example` to `.env` for production settings.

## What works
- **Cart** (server-side, cookie-identified): add/change/remove, stock limits, coupon codes. Prices always come from the database, never the browser.
- **Checkout**: validates phone/district/address, re-prices, checks stock, creates the order in one transaction.
- **Payments**
  - *Cash on Delivery*: marked paid automatically when the order is marked Delivered.
  - *bKash / Nagad (send-money)*: customer enters the TrxID; one TrxID can only back one order; admin verifies or rejects (customer can resubmit); an order can't be confirmed until verified.
  - *Card*: hosted gateway page via SSLCommerz (card data never touches your server). The result is re-verified server-to-server and the amount checked before anything is marked paid. Unpaid card orders are auto-cancelled after 60 min and stock is released.
  - Refunds are *recorded* in the admin (send the money back from your wallet/gateway account yourself).
- **Delivery tracking**: Pending → Confirmed → Packed → Shipped → Delivered (or Cancelled/Returned), enforced order. Assign courier + consignment ID + rider; add updates (Picked up, Out for delivery…). Customers track at `/track-order.html` with order number + the phone used at checkout (or their private link). Couriers can push updates to `POST /api/webhooks/courier`.
- **Admin** (live): dashboard, orders, order detail, tracking board, payments, coupons. Sign-in is rate-limited; sessions are HttpOnly cookies.

## Not done yet
- Products, collections, banners, SEO, pixels, customers, couriers-credentials and settings admin pages are still the original design preview (they save nothing). Product prices/stock live in the DB (`products` table, seeded from `public/assets/js/products-data.js`) but the product *pages* still show their static HTML prices, so change both if you change a price.
- No SMS/email to customers, and no automatic courier booking (Pathao/Steadfast/RedX APIs) — the consignment ID is entered by hand.
- The SSLCommerz adapter follows their documented API but has **not been run against their sandbox** — test with sandbox keys first. The real bKash/Nagad merchant APIs are not integrated (the manual TrxID flow is used).
- Replace `YOUR-USERNAME.github.io/YOUR-REPO` in the HTML head tags / sitemap with your domain.

## Deploy
Any host that runs Node 22.5+ (VPS, Railway, Render…) with a persistent disk for `data/`. Put it behind HTTPS (Caddy/nginx), set `DATABASE_URL`, `BASE_URL`, `TRUST_PROXY=1`, `NODE_ENV=production`. It is a long-running Node server (it also runs background clean-up timers), so use Render, Railway, Fly.io or a VPS; it is **not** set up for Vercel/Netlify serverless functions and it will not run on GitHub Pages (static only). With Neon you don't need a persistent disk; with SQLite, back up `data/velora.db`.

## Deploy on Vercel

1. Push the project to GitHub (never commit `.env`).
2. Vercel -> Add New Project -> import the repo. No build command needed; leave the defaults.
3. Project -> Settings -> Environment Variables: add `DATABASE_URL` (Neon pooled string), `NODE_ENV=production`,
   `BASE_URL=https://<your-project>.vercel.app`, `TRUST_PROXY=1`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`,
   `BKASH_NUMBER`, `NAGAD_NUMBER` (and `SSLCZ_*` if you use cards). Keep `PAYMENT_MOCK=0`.
4. Deploy. Admin: `https://<your-project>.vercel.app/admin/login.html`.

Vercel has no writable disk, so `DATABASE_URL` (Neon) is required there. `vercel.json` routes everything through `api/index.js`.
To change the admin password later, run `npm run admin:set -- email newpassword` on your computer with the same `DATABASE_URL` in `.env`.
