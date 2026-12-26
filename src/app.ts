import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import rateLimit from '@fastify/rate-limit';
import { pool } from './db.js';
import { config } from './config.js';
import { AppError, forbidden, notFound } from './errors.js';
import { authenticate, hashPassword, login, token, type Role } from './auth.js';
import { assertCanView, changeStatus, createOrder, getOrder, STATUSES, toJson } from './orders.js';
import { acceptOffer } from './dispatch.js';
import { ping } from './geo.js';
import { recordPayment, sign, verifySignature } from './payments.js';
import { track, closeStreams } from './tracking.js';
import { ask, delayReport } from './support.js';

const uuid = { type: 'string', format: 'uuid' } as const;
const lat = { type: 'number', minimum: -85, maximum: 85 } as const;
const lng = { type: 'number', minimum: -180, maximum: 180 } as const;
const point = { type: 'object', required: ['lat', 'lng'], properties: { lat, lng } } as const;
const params = (...names: string[]) => ({ type: 'object', properties: Object.fromEntries(names.map(n => [n, uuid])) });
const body = (required: string[], properties: object) => ({ type: 'object', required, properties });
const secured = [{ bearer: [] }];

export async function buildApp() {
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'warn' } });
  const allowedOrigins = new Set(config.frontendOrigins);

  app.addHook('onRequest', async (req, reply) => {
    const origin = req.headers.origin;
    if (origin) reply.header('vary', 'Origin');
    if (origin && allowedOrigins.has(origin)) {
      reply.header('access-control-allow-origin', origin);
      if (req.method === 'OPTIONS') {
        reply
          .header('access-control-allow-methods', 'GET, POST, OPTIONS')
          .header('access-control-allow-headers', 'Authorization, Content-Type, Idempotency-Key')
          .header('access-control-max-age', '600');
        return reply.code(204).send();
      }
    }
  });

  // Keep the raw bytes: the webhook signature is computed over them.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, raw, done) => {
    (req as any).rawBody = raw;
    try { done(null, raw ? JSON.parse(raw as string) : {}); }
    catch { done(new AppError(400, 'BAD_JSON', 'Body is not valid JSON')); }
  });

  app.setErrorHandler((err: any, req, reply) => {
    const status = err.validation ? 400 : err.status ?? err.statusCode ?? 500;
    if (status >= 500) req.log.error(err);
    const code = err.validation ? 'VALIDATION_ERROR' : err.code && err instanceof AppError ? err.code : status === 429 ? 'RATE_LIMITED' : status >= 500 ? 'INTERNAL' : 'BAD_REQUEST';
    reply.status(status).send({ error: { code, message: status >= 500 ? 'Something went wrong' : err.message, details: err.validation ?? err.details } });
  });
  app.setNotFoundHandler((_req, reply) => reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Route not found' } }));
  app.addHook('preClose', async () => closeStreams());

  await app.register(swagger, { openapi: { info: { title: 'Tomato Live', version: '1.0.0' }, components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } } } });
  await app.register(swaggerUi, { routePrefix: '/docs' });
  await app.register(rateLimit, { global: false });

  const limited = (max: number) => ({ rateLimit: { max, timeWindow: '1 minute' } });

  app.get('/health', async () => ({ ok: true }));

  app.post('/api/auth/register', { config: limited(20), schema: { body: body(['email', 'password', 'role'], {
    email: { type: 'string', format: 'email' }, password: { type: 'string', minLength: 8 },
    role: { type: 'string', enum: ['customer', 'restaurant', 'rider'] }, lat, lng,
  }) } }, async (req, reply) => {
    const b = req.body as any;
    if (b.role === 'restaurant' && (b.lat == null || b.lng == null)) throw new AppError(400, 'VALIDATION_ERROR', 'Restaurants need lat and lng');
    const { rows } = await pool.query(
      'INSERT INTO actors (role,email,password_hash,lat,lng) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (email) DO NOTHING RETURNING id',
      [b.role, b.email, await hashPassword(b.password), b.lat ?? null, b.lng ?? null]);
    if (!rows[0]) throw new AppError(409, 'EMAIL_TAKEN', 'Email is already registered');
    return reply.status(201).send({ id: rows[0].id, token: token(rows[0].id, b.role) });
  });

  app.post('/api/auth/login', { config: limited(20), schema: { body: body(['email', 'password'], { email: { type: 'string' }, password: { type: 'string' } }) } },
    async req => login((req.body as any).email, (req.body as any).password));

  app.get('/api/restaurants', { schema: { security: secured } }, async req => {
    authenticate(req, ['customer']);
    const { rows } = await pool.query(
      `SELECT id, lat, lng FROM actors WHERE role = 'restaurant' ORDER BY email NULLS LAST, id LIMIT 100`);
    return { restaurants: rows };
  });

  app.get('/api/orders', { schema: { security: secured } }, async req => {
    const u = authenticate(req, ['customer', 'restaurant', 'rider']);
    if (u.role === 'admin') {
      const { rows } = await pool.query('SELECT * FROM orders ORDER BY created_at DESC LIMIT 50');
      return { orders: await Promise.all(rows.map(toJson)) };
    }
    const column = u.role === 'customer' ? 'customer_id' : u.role === 'restaurant' ? 'restaurant_id' : 'rider_id';
    const { rows } = await pool.query(
      `SELECT * FROM orders WHERE ${column} = $1 ORDER BY created_at DESC LIMIT 50`, [u.sub]);
    return { orders: await Promise.all(rows.map(toJson)) };
  });

  app.post('/api/orders', { schema: {
    security: secured,
    headers: body(['idempotency-key'], { 'idempotency-key': { type: 'string', minLength: 1, maxLength: 200 } }),
    body: body(['restaurant_id'], {
      restaurant_id: uuid, total: { type: 'integer', minimum: 1 }, delivery_location: point,
      items: { type: 'array', maxItems: 50, items: { type: 'object', properties: { name: { type: 'string' }, qty: { type: 'integer', minimum: 1, maximum: 100 }, price: { type: 'integer', minimum: 0, maximum: 1000000 } } } },
    }),
  } }, async (req, reply) => {
    const u = authenticate(req, ['customer']);
    const { created, order } = await createOrder(u.sub, req.headers['idempotency-key'] as string, req.body);
    return reply.status(created ? 201 : 200).send(await toJson(order));
  });

  app.get('/api/orders/:id', { schema: { security: secured, params: params('id') } }, async req => {
    const u = authenticate(req, ['customer', 'restaurant', 'rider']);
    const o = await getOrder((req.params as any).id);
    assertCanView(u, o);
    return toJson(o);
  });

  app.post('/api/orders/:id/status', { schema: { security: secured, params: params('id'), body: body(['status'], { status: { type: 'string', enum: [...STATUSES] } }) } }, async req => {
    const u = authenticate(req, ['customer', 'restaurant', 'rider']);
    return toJson(await changeStatus(u, (req.params as any).id, (req.body as any).status));
  });

  app.get('/api/orders/:id/track', { schema: { security: secured, params: params('id'), querystring: { type: 'object', properties: { token: { type: 'string' } } } } }, async (req, reply) => {
    const u = authenticate(req, ['customer'], true);
    const id = (req.params as any).id;
    assertCanView(u, await getOrder(id));
    await track(req, reply, id);
  });

  const self = (req: any) => {
    const u = authenticate(req, ['rider']);
    if (u.role !== 'admin' && u.sub !== req.params.id) throw forbidden();
  };

  app.post('/api/riders/:id/location', { schema: { security: secured, params: params('id'), body: point } }, async req => {
    self(req);
    await ping((req.params as any).id, req.body as any);
    return { ok: true };
  });

  app.get('/api/riders/:id/offers', { schema: { security: secured, params: params('id') } }, async req => {
    self(req);
    const { rows } = await pool.query(
      `SELECT id AS offer_id, order_id, expires_at FROM offers WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > now() ORDER BY created_at`,
      [(req.params as any).id]);
    return { offers: rows };
  });

  app.post('/api/riders/:id/offers/:offerId/accept', { schema: { security: secured, params: params('id', 'offerId') } }, async req => {
    self(req);
    const p = req.params as any;
    return toJson(await acceptOffer(p.id, p.offerId));
  });

  app.post('/api/payments/webhook', { schema: { body: body(['id', 'type', 'data'], {
    id: { type: 'string', minLength: 1 }, type: { type: 'string' },
    data: body(['order_id', 'amount'], { order_id: uuid, amount: { type: 'integer' } }),
  }) },
    preValidation: async req => verifySignature(req.headers['x-signature'] as string, (req as any).rawBody ?? ''),
  }, async req => {
    const e = req.body as any;
    return e.type === 'payment.succeeded' ? recordPayment(e) : { received: true, ignored: true };
  });

  if (config.mockPaymentsEnabled) {
    app.post('/api/orders/:id/mock-payment', { config: limited(5), schema: { security: secured, params: params('id') } }, async req => {
      const u = authenticate(req, ['customer']);
      const order = await getOrder((req.params as any).id);
      assertCanView(u, order);
      const event = {
        id: randomUUID(),
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: order.total },
      };
      const raw = JSON.stringify(event);
      const timestamp = Math.floor(Date.now() / 1000);
      verifySignature(`t=${timestamp},v1=${sign(timestamp, raw)}`, raw);
      return recordPayment(event);
    });
  }

  app.post('/api/support/ask', { config: limited(20), schema: { security: secured, body: body(['question'], { question: { type: 'string', minLength: 1, maxLength: 500 }, order_id: uuid }) } }, async req => {
    const u = authenticate(req, ['customer']);
    const b = req.body as any;
    return ask(u, b.question, b.order_id);
  });

  app.get('/api/admin/delays', { schema: { security: secured } }, async req => {
    authenticate(req, []);
    return { delays: await delayReport() };
  });

  if (config.evalEnabled) {
    const count = { type: 'integer', minimum: 0, maximum: 1000, default: 0 };
    app.post('/api/eval/actors', { schema: { body: body(['near'], { riders: count, restaurants: count, customers: count, near: point, rider_capacity: { type: 'integer', minimum: 1, maximum: 10, default: 2 } }) } }, async req => {
      const b = req.body as any;
      const make = async (role: Role, n: number) => {
        const { rows } = await pool.query(
          `INSERT INTO actors (role, lat, lng, capacity)
           SELECT $1, $2 + (random()-0.5)*0.01, $3 + (random()-0.5)*0.01, $4 FROM generate_series(1, $5::int) RETURNING id, capacity`,
          [role, b.near.lat, b.near.lng, b.rider_capacity, n]);
        return rows.map(r => ({ id: r.id, token: token(r.id, role), ...(role === 'rider' && { capacity: r.capacity }) }));
      };
      return { riders: await make('rider', b.riders), restaurants: await make('restaurant', b.restaurants), customers: await make('customer', b.customers) };
    });
  }

  return app;
}
