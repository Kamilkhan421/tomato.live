import { config } from './config.js';
import { metres, position, type Point } from './geo.js';

const travel = (a: Point, b: Point) => (metres(a, b) * 1.3) / config.speedMps; // 1.3 = road detour factor

export async function eta(o: any, riderPos?: Point | null): Promise<number | null> {
  if (o.status === 'DELIVERED') return 0;
  if (o.status === 'CANCELLED') return null;
  const rest = { lat: o.rest_lat, lng: o.rest_lng }, drop = { lat: o.drop_lat, lng: o.drop_lng };
  const rider = riderPos ?? (o.rider_id ? await position(o.rider_id) : null);
  if (o.status === 'PICKED_UP') return Math.round(travel(rider ?? rest, drop));
  let prep = 0;
  if (o.status === 'PLACED') prep = config.prepSec;
  if (o.status === 'ACCEPTED') prep = Math.max(60, config.prepSec - (Date.now() - o.accepted_at.getTime()) / 1000);
  const toRestaurant = rider ? travel(rider, rest) : 300;
  return Math.round(Math.max(prep, toRestaurant) + travel(rest, drop));
}
