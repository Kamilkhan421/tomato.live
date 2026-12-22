import { createHmac, timingSafeEqual } from 'node:crypto';
import { tx } from './db.js';
import { config } from './config.js';
import { AppError } from './errors.js';
import { getOrder } from './orders.js';
import { publish } from './redis.js';

export const sign = (t: number, raw: string, secret = config.webhookSecret) =>
  createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');

export function verifySignature(header: string | undefined, raw: string) {
  const parts = Object.fromEntries((header ?? '').split(',').map(p => p.trim().split('=')));
  const t = Number(parts.t);
  const given = Buffer.from(parts.v1 ?? '', 'hex');
  const expected = Buffer.from(sign(t, raw), 'hex');
  if (!t || given.length !== expected.length || !timingSafeEqual(given, expected))
    throw new AppError(401, 'INVALID_SIGNATURE', 'Webhook signature is missing or wrong');
  if (Math.abs(Date.now() / 1000 - t) > 300)
    throw new AppError(401, 'STALE_SIGNATURE', 'Webhook timestamp is outside the 5 minute window');
}

export async function recordPayment(event: { id: string; data: { order_id: string; amount: number } }) {
  const result = await tx(async c => {
    const o = await getOrder(event.data.order_id, c, true);
    if (event.data.amount !== o.total) throw new AppError(422, 'AMOUNT_MISMATCH', 'Amount does not match the order total');
    const fresh = await c.query('INSERT INTO webhook_events (id, order_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [event.id, o.id]);
    if (!fresh.rowCount || o.paid_at) return { duplicate: true, order: o };
    await c.query(`UPDATE orders SET paid_at = now(), refund_due = (status = 'CANCELLED') WHERE id = $1`, [o.id]);
    return { duplicate: false, order: o };
  });
  if (!result.duplicate)
    await publish(`o:${result.order.id}`, 'payment', { order_id: result.order.id, status: result.order.status });
  return { received: true, duplicate: result.duplicate };
}
