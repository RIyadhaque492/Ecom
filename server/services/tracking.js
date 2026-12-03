'use strict';
const db = require('../db');
const { bad, HttpError } = require('../lib/http');
const { str } = require('../lib/validate');
const core = require('./core');
const orders = require('./orders');

const SUB_STATUSES = ['Picked up', 'In transit', 'Arrived at hub', 'Out for delivery', 'Delivery attempted'];

const getShipment = (t, orderId) => t.one('SELECT s.*, c.name AS courier_name FROM shipments s JOIN couriers c ON c.code = s.courier_code WHERE s.order_id = $1', [orderId]);

/** What the customer sees on the Track Order page. */
async function publicTracking(o) {
  const s = await getShipment(db, o.id);
  const events = (await db.all('SELECT title, detail, location, created_at FROM order_events WHERE order_id = $1 AND is_public = 1 ORDER BY created_at DESC, id DESC', [o.id]))
    .map((e) => ({ title: e.title, detail: e.detail, location: e.location, at: e.created_at }));
  const closed = o.status === 'Cancelled' || o.status === 'Returned';
  return {
    orderNo: o.order_no, status: o.status, stages: core.STAGES, stage: closed ? -1 : core.STATUS_STAGE[o.status],
    placedAt: o.created_at, total: o.total, district: o.district,
    payment: { method: o.payment_method, status: o.payment_status },
    courier: s ? {
      name: s.courier_name, consignmentId: s.consignment_id, trackingUrl: await core.publicUrlFor(db, s.courier_code, s.consignment_id),
      riderName: s.rider_name, riderPhone: s.rider_phone, eta: s.eta, subStatus: s.sub_status
    } : null,
    events
  };
}

async function assignShipment(order, input, actor) {
  if (!['Confirmed', 'Packed', 'Shipped'].includes(order.status)) throw bad('Couriers can be assigned once the order is confirmed.');
  const code = str(input.courier, { field: 'Courier', max: 30 }).toLowerCase();
  const courier = await db.one('SELECT * FROM couriers WHERE code = $1 AND active = 1', [code]);
  if (!courier) throw bad('Unknown courier');
  const consignment = str(input.consignmentId, { field: 'Consignment ID', max: 60, required: false });
  const rider = str(input.riderName, { field: 'Rider', max: 60, required: false });
  const riderPhone = str(input.riderPhone, { field: 'Rider phone', max: 20, required: false });
  const eta = str(input.eta, { field: 'ETA', max: 40, required: false });
  const weight = input.weightKg === '' || input.weightKg == null ? null : Number(input.weightKg);
  if (weight !== null && !(weight > 0 && weight < 100)) throw bad('Weight must be between 0 and 100 kg.');

  return db.tx(async (t) => {
    const cur = await core.lockOrder(t, order.id);
    if (!['Confirmed', 'Packed', 'Shipped'].includes(cur.status)) throw bad('Couriers can be assigned once the order is confirmed.');
    const cod = cur.payment_method === 'cod' && cur.payment_status !== 'paid' ? cur.total : 0;
    const ts = db.now();
    const had = await getShipment(t, order.id);
    if (had) {
      await t.run('UPDATE shipments SET courier_code=$1, consignment_id=$2, rider_name=$3, rider_phone=$4, eta=$5, weight_kg=$6, cod_amount=$7, updated_at=$8 WHERE id=$9',
        [code, consignment || null, rider || null, riderPhone || null, eta || null, weight, cod, ts, had.id]);
    } else {
      await t.run('INSERT INTO shipments (order_id,courier_code,consignment_id,rider_name,rider_phone,eta,weight_kg,cod_amount,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
        [order.id, code, consignment || null, rider || null, riderPhone || null, eta || null, weight, cod, ts, ts]);
    }
    await core.addEvent(t, order.id, {
      title: had ? `Courier updated: ${courier.name}` : `Courier assigned: ${courier.name}`,
      detail: consignment ? `Consignment ${consignment}` : null, actor, isPublic: cur.status === 'Shipped'
    });
    return getShipment(t, order.id);
  });
}

async function addTrackingEvent(order, input, actor) {
  const sub = str(input.subStatus, { field: 'Update', max: 40, required: false });
  if (sub && !SUB_STATUSES.includes(sub)) throw bad('Unknown tracking update');
  const title = str(input.title, { field: 'Title', max: 120, required: !sub }) || sub;
  const detail = str(input.detail, { field: 'Details', max: 300, required: false });
  const location = str(input.location, { field: 'Location', max: 80, required: false });
  return db.tx(async (t) => {
    const cur = await core.lockOrder(t, order.id);
    const s = await getShipment(t, order.id);
    if (!s) throw bad('Assign a courier first.');
    if (cur.status !== 'Shipped') throw bad('Tracking updates can only be added while the order is shipped.');
    if (sub) await t.run('UPDATE shipments SET sub_status = $1, updated_at = $2 WHERE id = $3', [sub, db.now(), s.id]);
    await core.addEvent(t, order.id, { status: 'Shipped', title, detail: detail || null, location: location || null, actor });
  });
}

/**
 * Couriers can push status changes here (POST /api/webhooks/courier, header x-webhook-secret).
 * Body: { consignment_id, status: 'picked_up'|'in_transit'|'out_for_delivery'|'delivered'|'returned', message?, location? }
 */
async function courierWebhook(body) {
  const cn = str(body.consignment_id, { field: 'consignment_id', max: 60 });
  const status = String(body.status || '').toLowerCase();
  const s = await db.one('SELECT * FROM shipments WHERE consignment_id = $1', [cn]);
  if (!s) throw new HttpError(404, 'Unknown consignment');
  const order = await db.one('SELECT * FROM orders WHERE id = $1', [s.order_id]);
  const map = { picked_up: 'Picked up', in_transit: 'In transit', at_hub: 'Arrived at hub', out_for_delivery: 'Out for delivery', delivery_attempted: 'Delivery attempted' };
  if (map[status]) {
    if (order.status !== 'Shipped') return { ignored: true };
    await addTrackingEvent(order, { subStatus: map[status], detail: body.message, location: body.location }, 'courier');
  } else if (status === 'delivered') {
    if (order.status === 'Shipped') await orders.changeStatus(order, 'Delivered', { actor: 'courier', note: body.message || null });
  } else if (status === 'returned') {
    if (order.status === 'Shipped') await orders.changeStatus(order, 'Returned', { actor: 'courier', note: body.message || null });
  } else throw bad('Unknown status');
  return { ok: true };
}

module.exports = { SUB_STATUSES, getShipment, publicTracking, assignShipment, addTrackingEvent, courierWebhook };
