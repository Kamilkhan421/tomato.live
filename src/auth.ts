import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import jwt from 'jsonwebtoken';
import type { FastifyRequest } from 'fastify';
import { pool } from './db.js';
import { config } from './config.js';
import { AppError, forbidden } from './errors.js';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';
export type User = { sub: string; role: Role };
const derive = promisify(scrypt) as (p: string, s: string, n: number) => Promise<Buffer>;

export const token = (id: string, role: Role) => jwt.sign({ sub: id, role }, config.jwtSecret, { expiresIn: '1d' });

export async function hashPassword(p: string) {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${(await derive(p, salt, 64)).toString('hex')}`;
}

export async function login(email: string, password: string) {
  const { rows: [a] } = await pool.query('SELECT id, role, password_hash FROM actors WHERE email = $1', [email]);
  const [salt, hash] = (a?.password_hash ?? 'x:00').split(':');
  const got = await derive(password, salt, 64);
  const want = Buffer.from(hash, 'hex');
  if (!a || got.length !== want.length || !timingSafeEqual(got, want))
    throw new AppError(401, 'BAD_CREDENTIALS', 'Wrong email or password');
  return { id: a.id, role: a.role, token: token(a.id, a.role) };
}

/** Accepts a Bearer header, or ?token= on the SSE route (EventSource cannot set headers). */
export function authenticate(req: FastifyRequest, roles: Role[], allowQuery = false): User {
  const raw = req.headers.authorization?.replace(/^Bearer /i, '') ?? (allowQuery ? (req.query as any).token : undefined);
  let user: User;
  try { user = jwt.verify(raw, config.jwtSecret, { algorithms: ['HS256'] }) as User; }
  catch { throw new AppError(401, 'UNAUTHORIZED', 'A valid token is required'); }
  if (user.role !== 'admin' && !roles.includes(user.role)) throw forbidden();
  return user;
}
