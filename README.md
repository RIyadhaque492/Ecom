# Velora — storefront + backend

Static storefront (`public/`) served by a small Node server (`server/`) with a SQLite database.
No `npm install` needed: it uses only Node 22.5+ built-ins.

## Run
```
npm start                       # http://localhost:3000
npm run dev                     # same, with the fake card page enabled for testing
npm test                        # 9 end-to-end API tests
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
Any host that runs Node 22.5+ (VPS, Railway, Render…) with a persistent disk for `data/`. Put it behind HTTPS (Caddy/nginx), set `BASE_URL`, `TRUST_PROXY=1`, `NODE_ENV=production`. It will not run on GitHub Pages (static only). Back up `data/velora.db`.
