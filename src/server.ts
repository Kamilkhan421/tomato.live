import { buildApp } from './app.js';
import { config } from './config.js';
import { migrate, pool } from './db.js';
import { startWorker } from './dispatch.js';
import { hashPassword } from './auth.js';

await migrate();
if (process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD)
  await pool.query(`INSERT INTO actors (role,email,password_hash) VALUES ('admin',$1,$2) ON CONFLICT (email) DO NOTHING`,
    [process.env.ADMIN_EMAIL, await hashPassword(process.env.ADMIN_PASSWORD)]);
const app = await buildApp();
const stop = config.runWorker ? startWorker() : async () => {};
await app.listen({ port: config.port, host: '0.0.0.0' });
console.log(`listening on ${config.port}`);
for (const sig of ['SIGINT', 'SIGTERM'] as const)
  process.once(sig, async () => { await stop(); await app.close(); process.exit(0); });
