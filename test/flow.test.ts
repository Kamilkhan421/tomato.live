// Needs real Postgres and Redis. Use a disposable database: it wipes the rider location keys.
process.env.EVAL_ENABLED = 'true';
process.env.ANTHROPIC_API_KEY = '';
process.env.FRONTEND_ORIGINS = 'https://tomato.example';
process.env.MOCK_PAYMENTS_ENABLED = 'true';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const { buildApp } = await import('../src/app.js');
const { migrate, pool } = await import('../src/db.js');
const { dispatch, expireOffer } = await import('../src/dispatch.js');
const { redis, queue } = await import('../src/redis.js');
const { sign } = await import('../src/payments.js');

let app: Awaited<ReturnType<typeof buildApp>>;
before(async () => { await migrate(); await queue.obliterate({ force: true }); app = await buildApp(); });
after(async () => { await app.close(); await queue.close(); redis.disconnect(); await pool.end(); setTimeout(() => process.exit(), 100); });

const near = { lat: 28.67, lng: 77.45 };
const call = (url: string, token?: string, payload?: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method: payload === undefined ? 'GET' : 'POST', url, payload: payload as any,
    headers: { ...(token && { authorization: `Bearer ${token}` }), ...headers } });

async function world(riders: number) {
  await redis.del('riders:geo', 'riders:seen');
  const a = (await call('/api/eval/actors', undefined, { riders, restaurants: 1, customers: 1, near })).json();
  for (const r of a.riders) await call(`/api/riders/${r.id}/location`, r.token, near);
  return a;
}
function webhook(order: any, id: string = randomUUID(), secret?: string) {
  const raw = JSON.stringify({ id, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
  const t = Math.floor(Date.now() / 1000);
  return call('/api/payments/webhook', undefined, raw, { 'content-type': 'application/json', 'x-signature': `t=${t},v1=${sign(t, raw, secret)}` });
}
const newOrder = async (a: any, key: string = randomUUID()) =>
  (await call('/api/orders', a.customers[0].token, { restaurant_id: a.restaurants[0].id }, { 'idempotency-key': key })).json();
const setStatus = (o: any, token: string, status: string) => call(`/api/orders/${o.id}/status`, token, { status });
async function readyOrder(a: any) {
  const o = await newOrder(a);
  await webhook(o);
  await setStatus(o, a.restaurants[0].token, 'ACCEPTED');
  await setStatus(o, a.restaurants[0].token, 'READY');
  return o;
}

test('idempotency, payment gate and webhook security', async () => {
  const a = await world(0);
  const key = randomUUID();
  const [x, y] = await Promise.all([newOrder(a, key), newOrder(a, key)]);
  assert.equal(x.id, y.id);
  assert.equal((await setStatus(x, a.restaurants[0].token, 'ACCEPTED')).statusCode, 409);
  assert.equal((await webhook(x, 'evt-forged', 'wrong')).statusCode, 401);
  const eventId = randomUUID();
  assert.equal((await webhook(x, eventId)).json().duplicate, false);
  assert.equal((await webhook(x, eventId)).json().duplicate, true);
  assert.equal((await setStatus(x, a.restaurants[0].token, 'DELIVERED')).statusCode, 409);
});

test('Vercel CORS preflight is allowed only for configured origins', async () => {
  const allowed = await app.inject({
    method: 'OPTIONS',
    url: '/api/orders',
    headers: {
      origin: 'https://tomato.example',
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'authorization,content-type,idempotency-key',
    },
  });
  assert.equal(allowed.statusCode, 204);
  assert.equal(allowed.headers['access-control-allow-origin'], 'https://tomato.example');

  const denied = await app.inject({ method: 'OPTIONS', url: '/api/orders', headers: { origin: 'https://other.example' } });
  assert.equal(denied.headers['access-control-allow-origin'], undefined);
});

test('demo checkout verifies a server-side signed payment before accepting', async () => {
  const a = await world(0);
  const order = await newOrder(a);
  const paid = await call(`/api/orders/${order.id}/mock-payment`, a.customers[0].token, {});
  assert.equal(paid.statusCode, 200);
  assert.equal(paid.json().duplicate, false);
  assert.equal((await setStatus(order, a.restaurants[0].token, 'ACCEPTED')).statusCode, 200);
});

test('parallel dispatch gives one offer per order', async () => {
  const a = await world(10);
  const o = await readyOrder(a);
  await Promise.all(Array.from({ length: 30 }, () => dispatch(o.id)));
  const { rows } = await pool.query(`SELECT * FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [o.id]);
  assert.equal(rows.length, 1);
});

test('rider never exceeds capacity; late accept is refused', async () => {
  const a = await world(1);
  const rider = a.riders[0];
  const orders = [];
  for (let i = 0; i < 5; i++) orders.push(await readyOrder(a));
  await Promise.all(orders.map(o => dispatch(o.id)));
  const { offers } = (await call(`/api/riders/${rider.id}/offers`, rider.token)).json();
  assert.equal(offers.length, 2);
  await pool.query(`UPDATE offers SET expires_at = now() - interval '1 second' WHERE id = $1`, [offers[0].offer_id]);
  const url = (i: number) => `/api/riders/${rider.id}/offers/${offers[i].offer_id}/accept`;
  assert.equal((await call(url(0), rider.token, {})).statusCode, 409);
  await expireOffer(offers[0].offer_id);
  assert.equal((await call(url(1), rider.token, {})).statusCode, 200);
  const { rows } = await pool.query('SELECT load FROM actors WHERE id = $1', [rider.id]);
  assert.equal(rows[0].load, 1);
});

test('support reports rider location from the live location store', async () => {
  const a = await world(1);
  const o = await readyOrder(a);
  await dispatch(o.id);
  const { offers } = (await call(`/api/riders/${a.riders[0].id}/offers`, a.riders[0].token)).json();
  await call(`/api/riders/${a.riders[0].id}/offers/${offers[0].offer_id}/accept`, a.riders[0].token, {});

  const response = await call('/api/support/ask', a.customers[0].token, {
    question: 'Where is my order?',
    order_id: o.id,
  });
  assert.equal(response.statusCode, 200);
  assert.match(response.json().answer, /28\.67000, 77\.45000/);
});
