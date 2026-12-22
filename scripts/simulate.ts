// BASE_URL=... npm run simulate   (the server needs EVAL_ENABLED=true)
import { createHmac, randomUUID } from 'node:crypto';
const BASE = process.env.BASE_URL ?? 'http://localhost:3000';
const SECRET = process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const RIDERS = Number(process.env.RIDERS ?? 100), ORDERS = Number(process.env.ORDERS ?? 200);
const near = { lat: 28.67, lng: 77.45 };
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function api(path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  const raw = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
  const res = await fetch(BASE + path, { method: raw === undefined ? 'GET' : 'POST', body: raw,
    headers: { ...(raw !== undefined && { 'content-type': 'application/json' }), ...(token && { authorization: `Bearer ${token}` }), ...headers } });
  const json: any = await res.json();
  if (!res.ok) throw new Error(`${path} ${res.status} ${json.error?.code}`);
  return json;
}

const a = await api('/api/eval/actors', undefined, { riders: RIDERS, restaurants: 10, customers: 20, near });
const delivered = new Set<string>(), mine = new Set<string>(), assigned = new Map<string, string>();
let doubles = 0;

const riders = a.riders.map(async (r: any) => {
  const pos = { lat: near.lat + (Math.random() - 0.5) * 0.02, lng: near.lng + (Math.random() - 0.5) * 0.02 };
  let lastPing = 0;
  while (delivered.size < ORDERS) {
    try {
      if (Date.now() - lastPing >= 5000) {
        pos.lat += (Math.random() - 0.5) * 0.001; pos.lng += (Math.random() - 0.5) * 0.001;
        await api(`/api/riders/${r.id}/location`, r.token, pos);
        lastPing = Date.now();
      }
      for (const o of (await api(`/api/riders/${r.id}/offers`, r.token)).offers) {
        await api(`/api/riders/${r.id}/offers/${o.offer_id}/accept`, r.token, {});
        if (assigned.has(o.order_id)) doubles++;
        assigned.set(o.order_id, r.id);
        await sleep(2000);
        await api(`/api/orders/${o.order_id}/status`, r.token, { status: 'PICKED_UP' });
        await sleep(3000);
        await api(`/api/orders/${o.order_id}/status`, r.token, { status: 'DELIVERED' });
        if (mine.has(o.order_id)) delivered.add(o.order_id);
      }
    } catch (e: any) { console.error(e.message); }
    await sleep(1000);
  }
});

const started = Date.now();
for (let i = 0; i < ORDERS; i++) {
  const c = a.customers[i % 20], rest = a.restaurants[i % 10];
  const o = await api('/api/orders', c.token, { restaurant_id: rest.id }, { 'idempotency-key': randomUUID() });
  mine.add(o.id);
  const raw = JSON.stringify({ id: randomUUID(), type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
  const t = Math.floor(Date.now() / 1000);
  await api('/api/payments/webhook', undefined, raw, { 'x-signature': `t=${t},v1=${createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex')}` });
  await api(`/api/orders/${o.id}/status`, rest.token, { status: 'ACCEPTED' });
  await api(`/api/orders/${o.id}/status`, rest.token, { status: 'READY' });
}
const timeout = setTimeout(() => { console.log(`timeout: delivered ${delivered.size}/${ORDERS}`); process.exit(1); }, 180000);
await Promise.all(riders);
clearTimeout(timeout);
console.log(`delivered ${delivered.size}/${ORDERS}, double assignments ${doubles}, ${(Date.now() - started) / 1000}s`);
