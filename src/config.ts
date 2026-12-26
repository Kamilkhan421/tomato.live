const n = (k: string, d: number) => Number(process.env[k] ?? d);
export const config = {
  port: n('PORT', 3000),
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://tomato:tomato@localhost:5432/tomato',
  redisUrl: process.env.REDIS_URL ?? 'redis://localhost:6379',
  jwtSecret: process.env.JWT_SECRET ?? 'dev-only-secret',
  webhookSecret: process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test',
  evalEnabled: process.env.EVAL_ENABLED === 'true',
  mockPaymentsEnabled: process.env.MOCK_PAYMENTS_ENABLED === 'true',
  frontendOrigins: (process.env.FRONTEND_ORIGINS ?? '').split(',').map(origin => origin.trim()).filter(Boolean),
  runWorker: process.env.RUN_WORKER !== 'false',
  radiusKm: n('DISPATCH_RADIUS_KM', 5),
  offerTtlSec: n('OFFER_TTL_SEC', 30),
  offlineMs: n('OFFLINE_AFTER_SEC', 60) * 1000,
  prepSec: n('PREP_SEC', 900),
  speedMps: n('RIDER_SPEED_MPS', 5),
  anthropicKey: process.env.ANTHROPIC_API_KEY,
  aiModel: process.env.AI_MODEL ?? 'claude-haiku-5-5',
};
if (process.env.NODE_ENV === 'production' && !process.env.JWT_SECRET) throw new Error('JWT_SECRET is required');
