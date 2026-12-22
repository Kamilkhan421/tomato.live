import pg from 'pg';
import { config } from './config.js';

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: Number(process.env.PG_POOL ?? 20) });

export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}

export async function migrate() {
  await pool.query(`
  CREATE TABLE IF NOT EXISTS actors (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    role text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
    email text UNIQUE, password_hash text,
    lat double precision, lng double precision,
    capacity int NOT NULL DEFAULT 2,
    load int NOT NULL DEFAULT 0,
    CHECK (load >= 0 AND load <= capacity));
  CREATE TABLE IF NOT EXISTS orders (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    customer_id uuid NOT NULL REFERENCES actors, restaurant_id uuid NOT NULL REFERENCES actors,
    rider_id uuid REFERENCES actors,
    status text NOT NULL DEFAULT 'PLACED',
    total int NOT NULL, items jsonb NOT NULL,
    rest_lat double precision NOT NULL, rest_lng double precision NOT NULL,
    drop_lat double precision NOT NULL, drop_lng double precision NOT NULL,
    idem_key text NOT NULL, idem_hash text NOT NULL,
    refund_due boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(), paid_at timestamptz, accepted_at timestamptz,
    ready_at timestamptz, picked_up_at timestamptz, delivered_at timestamptz, cancelled_at timestamptz,
    UNIQUE (customer_id, idem_key));
  CREATE INDEX IF NOT EXISTS orders_waiting ON orders (ready_at) WHERE status = 'READY' AND rider_id IS NULL;
  CREATE TABLE IF NOT EXISTS offers (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id uuid NOT NULL REFERENCES orders, rider_id uuid NOT NULL REFERENCES actors,
    status text NOT NULL DEFAULT 'PENDING',
    expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
  CREATE UNIQUE INDEX IF NOT EXISTS one_live_offer ON offers (order_id) WHERE status IN ('PENDING','ACCEPTED');
  CREATE INDEX IF NOT EXISTS offers_rider ON offers (rider_id, status);
  CREATE TABLE IF NOT EXISTS webhook_events (id text PRIMARY KEY, order_id uuid NOT NULL, received_at timestamptz NOT NULL DEFAULT now());
  `);
}
