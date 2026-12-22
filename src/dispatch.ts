import { Worker } from 'bullmq';
import { pool, tx } from './db.js';
import { config } from './config.js';
import { AppError, notFound } from './errors.js';
import { getOrder } from './orders.js';
import { nearest, pruneOffline } from './geo.js';
import { enqueueDispatch, publish, queue, redis } from './redis.js';

/**
 * Offer a READY order to the nearest rider with spare capacity.
 * Safe to run any number of times in parallel: the order row lock serialises attempts,
 * the capacity check is a conditional UPDATE, and a partial unique index backs both.
 */
export async function dispatch(orderId: string): Promise<string | null> {
  const o = await getOrder(orderId);
  if (o.status !== 'READY' || o.rider_id) return null;

  // Skip riders who let this order's offer lapse recently.
  const { rows: lapsed } = await pool.query(
    `SELECT rider_id FROM offers WHERE order_id = $1 AND status = 'EXPIRED' AND expires_at > now() - interval '2 minutes'`, [orderId]);
  const skip = new Set(lapsed.map(r => r.rider_id));
  const candidates = (await nearest({ lat: o.rest_lat, lng: o.rest_lng })).filter(id => !skip.has(id));
  if (!candidates.length) return null;

  // Cheap pre-filter so full riders do not each cost a transaction.
  const { rows: free } = await pool.query(
    `SELECT id FROM actors WHERE id = ANY($1::uuid[]) AND role = 'rider' AND load < capacity`, [candidates]);
  const available = new Set(free.map(r => r.id));

  for (const riderId of candidates.filter(id => available.has(id))) {
    const result = await tx(async c => {
      const locked = await getOrder(orderId, c, true);
      if (locked.status !== 'READY' || locked.rider_id) return 'stop';
      const live = await c.query(`SELECT 1 FROM offers WHERE order_id = $1 AND status IN ('PENDING','ACCEPTED')`, [orderId]);
      if (live.rowCount) return 'stop';
      const reserved = await c.query('UPDATE actors SET load = load + 1 WHERE id = $1 AND load < capacity', [riderId]);
      if (!reserved.rowCount) return 'full';
      const { rows } = await c.query(
        `INSERT INTO offers (order_id, rider_id, expires_at)
         VALUES ($1, $2, clock_timestamp() + make_interval(secs => $3)) RETURNING id`,
        [orderId, riderId, config.offerTtlSec]);
      return { offerId: rows[0].id as string };
    });
    if (result === 'stop') return null;
    if (result === 'full') continue;
    await queue.add('expire', { offerId: result.offerId },
      { delay: config.offerTtlSec * 1000 + 100, jobId: `x-${result.offerId}` });
    return result.offerId;
  }
  return null; // nobody free: the sweeper retries
}

export async function expireOffer(offerId: string) {
  const { rows: [offer] } = await pool.query('SELECT order_id FROM offers WHERE id = $1', [offerId]);
  if (!offer) return;
  const expired = await tx(async c => {
    await getOrder(offer.order_id, c, true); // lock order first, same order as accept
    const { rows } = await c.query(
      `UPDATE offers SET status = 'EXPIRED' WHERE id = $1 AND status = 'PENDING' AND expires_at <= clock_timestamp() RETURNING rider_id`, [offerId]);
    if (!rows[0]) return false;
    await c.query('UPDATE actors SET load = load - 1 WHERE id = $1', [rows[0].rider_id]);
    return true;
  });
  if (expired) await enqueueDispatch(offer.order_id);
}

export async function acceptOffer(riderId: string, offerId: string) {
  const { rows: [offer] } = await pool.query('SELECT order_id FROM offers WHERE id = $1 AND rider_id = $2', [offerId, riderId]);
  if (!offer) throw notFound('Offer');
  const order = await tx(async c => {
    const o = await getOrder(offer.order_id, c, true);
    const { rows: [current] } = await c.query('SELECT status FROM offers WHERE id = $1', [offerId]);
    if (current.status === 'ACCEPTED') return o; // retried request
    const ok = await c.query(
      `UPDATE offers SET status = 'ACCEPTED' WHERE id = $1 AND status = 'PENDING' AND expires_at > clock_timestamp()`, [offerId]);
    if (!ok.rowCount || o.status !== 'READY') throw new AppError(409, 'OFFER_EXPIRED', 'This offer is no longer available');
    const { rows } = await c.query('UPDATE orders SET rider_id = $2 WHERE id = $1 RETURNING *', [o.id, riderId]);
    return rows[0];
  });
  await publish(`o:${order.id}`, 'status', { order_id: order.id, status: order.status, rider_id: riderId });
  return order;
}

/** Safety net: lost jobs, orders still waiting for a free rider, silent riders. */
export async function sweep() {
  const overdue = await pool.query(`SELECT id FROM offers WHERE status = 'PENDING' AND expires_at <= now() LIMIT 500`);
  for (const r of overdue.rows) await expireOffer(r.id);
  const waiting = await pool.query(
    `SELECT id FROM orders o WHERE status = 'READY' AND rider_id IS NULL
     AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status IN ('PENDING','ACCEPTED'))
     ORDER BY ready_at LIMIT 500`);
  for (const r of waiting.rows) await enqueueDispatch(r.id);
  await pruneOffline();
}

export function startWorker() {
  const worker = new Worker('dispatch', async job => {
    if (job.name === 'dispatch') await dispatch(job.data.orderId);
    else await expireOffer(job.data.offerId);
  }, { connection: redis.duplicate(), concurrency: 10 });
  worker.on('error', e => console.error('worker', e.message));
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await sweep(); } catch (e) { console.error('sweep', e); } finally { busy = false; }
  }, 2000);
  return async () => { clearInterval(timer); await worker.close(); };
}
