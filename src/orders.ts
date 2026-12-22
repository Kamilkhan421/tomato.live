import { createHash } from 'node:crypto';
import type pg from 'pg';
import { pool, tx } from './db.js';
import { AppError, forbidden, notFound } from './errors.js';
import { enqueueDispatch, publish } from './redis.js';
import { eta } from './eta.js';
import type { User } from './auth.js';

export const STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
type Status = (typeof STATUSES)[number];

/** from -> to -> roles allowed (admin may perform any legal transition) */
const TRANSITIONS: Record<Status, Partial<Record<Status, string[]>>> = {
  PLACED: { ACCEPTED: ['restaurant'], CANCELLED: ['customer', 'restaurant'] },
  ACCEPTED: { READY: ['restaurant'], CANCELLED: ['restaurant'] },
  READY: { PICKED_UP: ['rider'], CANCELLED: ['restaurant'] },
  PICKED_UP: { DELIVERED: ['rider'] },
  DELIVERED: {},
  CANCELLED: {},
};
const STAMP: Record<Status, string> = {
  PLACED: 'created_at', ACCEPTED: 'accepted_at', READY: 'ready_at',
  PICKED_UP: 'picked_up_at', DELIVERED: 'delivered_at', CANCELLED: 'cancelled_at',
};

export async function toJson(o: any) {
  return {
    id: o.id, status: o.status, total: o.total, items: o.items,
    customer_id: o.customer_id, restaurant_id: o.restaurant_id, rider_id: o.rider_id,
    payment_status: o.paid_at ? (o.refund_due ? 'refund_due' : 'paid') : 'pending',
    eta_seconds: await eta(o), created_at: o.created_at,
  };
}

export function assertCanView(u: User, o: any) {
  if (u.role !== 'admin' && ![o.customer_id, o.restaurant_id, o.rider_id].includes(u.sub)) throw forbidden();
}

export async function getOrder(id: string, db: pg.Pool | pg.PoolClient = pool, lock = false) {
  const { rows } = await db.query(`SELECT * FROM orders WHERE id = $1 ${lock ? 'FOR UPDATE' : ''}`, [id]);
  if (!rows[0]) throw notFound('Order');
  return rows[0];
}

export async function createOrder(customerId: string, key: string, body: any) {
  const hash = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  const actors = await pool.query('SELECT id, role, lat, lng FROM actors WHERE id = ANY($1::uuid[])',
    [[customerId, body.restaurant_id]]);
  const restaurant = actors.rows.find(a => a.id === body.restaurant_id && a.role === 'restaurant');
  const customer = actors.rows.find(a => a.id === customerId);
  if (!restaurant) throw new AppError(422, 'UNKNOWN_RESTAURANT', 'restaurant_id does not match a restaurant');
  const drop = body.delivery_location ?? customer;
  if (drop?.lat == null) throw new AppError(422, 'NO_DELIVERY_LOCATION', 'delivery_location is required');

  const items = body.items ?? [];
  const priced = items.reduce((s: number, i: any) => s + (i.price ?? 0) * (i.qty ?? 1), 0);
  const total = priced || body.total || 100;

  const ins = await pool.query(
    `INSERT INTO orders (customer_id, restaurant_id, total, items, rest_lat, rest_lng, drop_lat, drop_lng, idem_key, idem_hash)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (customer_id, idem_key) DO NOTHING RETURNING *`,
    [customerId, restaurant.id, total, JSON.stringify(items), restaurant.lat, restaurant.lng, drop.lat, drop.lng, key, hash]);
  if (ins.rows[0]) return { created: true, order: ins.rows[0] };

  const { rows: [existing] } = await pool.query('SELECT * FROM orders WHERE customer_id = $1 AND idem_key = $2', [customerId, key]);
  if (existing.idem_hash !== hash)
    throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was used with a different body');
  return { created: false, order: existing };
}

/** Ends the live offer (if any) and frees rider capacity. Caller must hold the order row lock. */
export async function releaseOffer(c: pg.PoolClient, orderId: string, status: 'CANCELLED' | 'DONE') {
  const { rows } = await c.query(
    `UPDATE offers SET status = $2 WHERE order_id = $1 AND status IN ('PENDING','ACCEPTED') RETURNING rider_id`,
    [orderId, status]);
  for (const r of rows) await c.query('UPDATE actors SET load = load - 1 WHERE id = $1', [r.rider_id]);
}

export async function changeStatus(u: User, orderId: string, to: Status) {
  const order = await tx(async c => {
    const o = await getOrder(orderId, c, true);
    assertCanView(u, o);
    const roles = TRANSITIONS[o.status as Status][to];
    if (!roles) throw new AppError(409, 'ILLEGAL_TRANSITION', `Cannot go from ${o.status} to ${to}`);
    if (u.role !== 'admin' && !roles.includes(u.role)) throw forbidden();
    if (to === 'ACCEPTED' && !o.paid_at) throw new AppError(409, 'PAYMENT_PENDING', 'Order is not paid yet');
    if (to === 'PICKED_UP' && !o.rider_id) throw new AppError(409, 'NO_RIDER', 'No rider is assigned yet');
    if (to === 'CANCELLED' || to === 'DELIVERED') await releaseOffer(c, o.id, to === 'DELIVERED' ? 'DONE' : 'CANCELLED');
    const { rows } = await c.query(
      `UPDATE orders SET status = $2, ${STAMP[to]} = now(),
       refund_due = ($2 = 'CANCELLED' AND paid_at IS NOT NULL) WHERE id = $1 RETURNING *`, [o.id, to]);
    return rows[0];
  });
  await publish(`o:${order.id}`, 'status', { order_id: order.id, status: order.status, rider_id: order.rider_id });
  if (to === 'READY') await enqueueDispatch(order.id);
  return order;
}
