'use strict';
const { db, tx, now } = require('../db');
const { bad, HttpError } = require('../lib/http');
const { str } = require('../lib/validate');
const core = require('./core');
const orders = require('./orders');

const SUB_STATUSES = ['Picked up', 'In transit', 'Arrived at hub', 'Out for delivery', 'Delivery attempted'];

function getShipment(orderId) {
  return db.prepare(`SELECT s.*, c.name AS courier_name FROM shipments s JOIN couriers c ON c.code = s.courier_code WHERE s.order_id = ?`).get(orderId);
}

/** What the customer sees on the Track Order page. */
function publicTracking(o) {
  const s = getShipment(o.id);
  const events = db.prepare('SELECT title, detail, location, created_at FROM order_events WHERE order_id = ? AND is_public = 1 ORDER BY created_at DESC, id DESC').all(o.id)
    .map((e) => ({ title: e.title, detail: e.detail, location: e.location, at: e.created_at }));
  const closed = o.status === 'Cancelled' || o.status === 'Returned';
  return {
    orderNo: o.order_no, status: o.status, stages: core.STAGES, stage: closed ? -1 : core.STATUS_STAGE[o.status],
    placedAt: o.created_at, total: o.total, district: o.district,
    payment: { method: o.payment_method, status: o.payment_status },
    courier: s ? {
      name: s.courier_name, consignmentId: s.consignment_id, trackingUrl: core.publicUrlFor(s.courier_code, s.consignment_id),
      riderName: s.rider_name, riderPhone: s.rider_phone, eta: s.eta, subStatus: s.sub_status
    } : null,
    events
  };
}

function assignShipment(order, input, actor) {
  if (!['Confirmed', 'Packed', 'Shipped'].includes(order.status)) throw bad('Couriers can be assigned once the order is confirmed.');
  const code = str(input.courier, { field: 'Courier', max: 30 }).toLowerCase();
  const courier = db.prepare('SELECT * FROM couriers WHERE code = ? AND active = 1').get(code);
  if (!courier) throw bad('Unknown courier');
  const consignment = str(input.consignmentId, { field: 'Consignment ID', max: 60, required: false });
  const rider = str(input.riderName, { field: 'Rider', max: 60, required: false });
  const riderPhone = str(input.riderPhone, { field: 'Rider phone', max: 20, required: false });
  const eta = str(input.eta, { field: 'ETA', max: 40, required: false });
  const weight = input.weightKg === '' || input.weightKg == null ? null : Number(input.weightKg);
  if (weight !== null && !(weight > 0 && weight < 100)) throw bad('Weight must be between 0 and 100 kg.');
  const cod = order.payment_method === 'cod' && order.payment_status !== 'paid' ? order.total : 0;

  return tx(() => {
    const t = now();
    const had = getShipment(order.id);
    if (had) {
      db.prepare('UPDATE shipments SET courier_code=?, consignment_id=?, rider_name=?, rider_phone=?, eta=?, weight_kg=?, cod_amount=?, updated_at=? WHERE id=?')
        .run(code, consignment || null, rider || null, riderPhone || null, eta || null, weight, cod, t, had.id);
    } else {
      db.prepare('INSERT INTO shipments (order_id,courier_code,consignment_id,rider_name,rider_phone,eta,weight_kg,cod_amount,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(order.id, code, consignment || null, rider || null, riderPhone || null, eta || null, weight, cod, t, t);
    }
    core.addEvent(order.id, {
      title: had ? `Courier updated: ${courier.name}` : `Courier assigned: ${courier.name}`,
      detail: consignment ? `Consignment ${consignment}` : null, actor, isPublic: order.status === 'Shipped'
    });
    return getShipment(order.id);
  });
}

function addTrackingEvent(order, input, actor) {
  const s = getShipment(order.id);
  if (!s) throw bad('Assign a courier first.');
  if (order.status !== 'Shipped') throw bad('Tracking updates can only be added while the order is shipped.');
  const sub = str(input.subStatus, { field: 'Update', max: 40, required: false });
  if (sub && !SUB_STATUSES.includes(sub)) throw bad('Unknown tracking update');
  const title = str(input.title, { field: 'Title', max: 120, required: !sub }) || sub;
  const detail = str(input.detail, { field: 'Details', max: 300, required: false });
  const location = str(input.location, { field: 'Location', max: 80, required: false });
  return tx(() => {
    if (sub) db.prepare('UPDATE shipments SET sub_status = ?, updated_at = ? WHERE id = ?').run(sub, now(), s.id);
    core.addEvent(order.id, { status: 'Shipped', title, detail: detail || null, location: location || null, actor });
  });
}

/**
 * Couriers can push status changes here (POST /api/webhooks/courier, header x-webhook-secret).
 * Body: { consignment_id, status: 'picked_up'|'in_transit'|'out_for_delivery'|'delivered'|'returned', message?, location? }
 */
function courierWebhook(body) {
  const cn = str(body.consignment_id, { field: 'consignment_id', max: 60 });
  const status = String(body.status || '').toLowerCase();
  const s = db.prepare('SELECT * FROM shipments WHERE consignment_id = ?').get(cn);
  if (!s) throw new HttpError(404, 'Unknown consignment');
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(s.order_id);
  const map = { picked_up: 'Picked up', in_transit: 'In transit', at_hub: 'Arrived at hub', out_for_delivery: 'Out for delivery', delivery_attempted: 'Delivery attempted' };
  if (map[status]) {
    if (order.status !== 'Shipped') return { ignored: true };
    addTrackingEvent(order, { subStatus: map[status], detail: body.message, location: body.location }, 'courier');
  } else if (status === 'delivered') {
    if (order.status === 'Shipped') orders.changeStatus(order, 'Delivered', { actor: 'courier', note: body.message || null });
  } else if (status === 'returned') {
    if (order.status === 'Shipped') orders.changeStatus(order, 'Returned', { actor: 'courier', note: body.message || null });
  } else throw bad('Unknown status');
  return { ok: true };
}

module.exports = { SUB_STATUSES, getShipment, publicTracking, assignShipment, addTrackingEvent, courierWebhook };
