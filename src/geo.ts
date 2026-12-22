import { redis } from './redis.js';
import { config } from './config.js';

export type Point = { lat: number; lng: number };
const GEO = 'riders:geo', SEEN = 'riders:seen';

/** One round trip per ping, nothing written to Postgres. */
export async function ping(riderId: string, p: Point) {
  const at = Date.now();
  await redis.pipeline()
    .geoadd(GEO, p.lng, p.lat, riderId)
    .zadd(SEEN, at, riderId)
    .publish('events', JSON.stringify({ key: `r:${riderId}`, type: 'location', data: { rider_id: riderId, ...p, at } }))
    .exec();
}

export async function position(riderId: string): Promise<Point | null> {
  const [pos] = await redis.geopos(GEO, riderId);
  return pos ? { lng: Number(pos[0]), lat: Number(pos[1]) } : null;
}

/** Online riders within the radius, nearest first. */
export async function nearest(p: Point): Promise<string[]> {
  const ids = (await redis.call('GEOSEARCH', GEO, 'FROMLONLAT', p.lng, p.lat,
    'BYRADIUS', config.radiusKm, 'km', 'ASC', 'COUNT', 500)) as string[];
  if (!ids.length) return [];
  const seen = await redis.zmscore(SEEN, ...ids);
  const cutoff = Date.now() - config.offlineMs;
  return ids.filter((_, i) => Number(seen[i] ?? 0) > cutoff);
}

export async function pruneOffline() {
  const stale = await redis.zrangebyscore(SEEN, '-inf', Date.now() - config.offlineMs);
  if (stale.length) await redis.pipeline().zrem(GEO, ...stale).zrem(SEEN, ...stale).exec();
}

export function metres(a: Point, b: Point) {
  const rad = Math.PI / 180;
  const h = Math.sin((b.lat - a.lat) * rad / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin((b.lng - a.lng) * rad / 2) ** 2;
  return 12742000 * Math.asin(Math.sqrt(h));
}
