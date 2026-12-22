import { Redis } from 'ioredis';
import { Queue } from 'bullmq';
import { config } from './config.js';

const connect = () => new Redis(config.redisUrl, { maxRetriesPerRequest: null });
export const redis = connect();
export const subscriber = connect();
export const queueConnection = connect();
export const queue = new Queue('dispatch', {
  connection: queueConnection,
  defaultJobOptions: { removeOnComplete: true, removeOnFail: true },
});

/** Fan-out to the SSE gateway. `key` is "o:<orderId>" or "r:<riderId>". */
export const publish = (key: string, type: string, data: object) =>
  redis.publish('events', JSON.stringify({ key, type, data }));

/** jobId dedupes: an order has at most one queued dispatch job. */
export const enqueueDispatch = (orderId: string) =>
  queue.add('dispatch', { orderId }, { jobId: `d-${orderId}` });
