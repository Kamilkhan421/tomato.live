import type { FastifyReply, FastifyRequest } from 'fastify';
import { subscriber } from './redis.js';
import { getOrder } from './orders.js';
import { eta } from './eta.js';
import { position } from './geo.js';
import { config } from './config.js';

type Event = { key: string; type: string; data: any };
const listeners = new Map<string, Set<(e: Event) => void>>();
const open = new Set<() => void>();
let started: Promise<unknown> | undefined;

function start() {
  return (started ??= (async () => {
    subscriber.on('message', (_c, msg) => {
      const e = JSON.parse(msg) as Event;
      listeners.get(e.key)?.forEach(fn => fn(e));
    });
    await subscriber.subscribe('events');
  })());
}
const on = (key: string, fn: (e: Event) => void) => (listeners.get(key) ?? listeners.set(key, new Set()).get(key)!).add(fn);
const off = (key: string, fn: (e: Event) => void) => {
  listeners.get(key)?.delete(fn);
  if (!listeners.get(key)?.size) listeners.delete(key);
};
export const closeStreams = () => open.forEach(close => close());

export async function track(req: FastifyRequest, reply: FastifyReply, orderId: string) {
  await start();
  reply.hijack();
  const res = reply.raw;
  const origin = req.headers.origin;
  const corsOrigin = origin && config.frontendOrigins.includes(origin) ? origin : undefined;
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
    ...(corsOrigin && { 'access-control-allow-origin': corsOrigin, vary: 'Origin' }),
  });
  const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);

  let riderKey: string | undefined;
  let order: any;
  let closed = false;
  const follow = (riderId: string | null) => {
    if (closed || !riderId || riderKey) return;
    riderKey = `r:${riderId}`;
    on(riderKey, onEvent);
  };
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(beat);
    off(`o:${orderId}`, onEvent);
    if (riderKey) off(riderKey, onEvent);
    open.delete(close);
    res.end();
  };
  async function onEvent(e: Event) {
    try {
      if (closed) return;
      if (e.type === 'location') {
        if (order) send('location', { ...e.data, order_id: orderId, eta_seconds: await eta(order, e.data) });
        return;
      }
      order = await getOrder(orderId);
      follow(order.rider_id);
      send(e.type, { ...e.data, eta_seconds: await eta(order) });
      if (['DELIVERED', 'CANCELLED'].includes(order.status)) close();
    } catch (err) { req.log.error(err); close(); }
  }
  const beat = setInterval(() => res.write(': ping\n\n'), 15000);
  open.add(close);
  req.raw.on('close', close);

  on(`o:${orderId}`, onEvent); // subscribe before reading, so nothing is missed
  order = await getOrder(orderId);
  follow(order.rider_id);
  send('snapshot', {
    order_id: orderId, status: order.status, rider_id: order.rider_id,
    location: order.rider_id ? await position(order.rider_id) : null, eta_seconds: await eta(order),
  });
  if (['DELIVERED', 'CANCELLED'].includes(order.status)) close();
}
