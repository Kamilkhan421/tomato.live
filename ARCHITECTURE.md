# Tomato Live architecture

## System diagram

```mermaid
flowchart LR
  Browser[Role-based web UI<br/>Vercel static site]
  API[Fastify API<br/>REST + SSE]
  Worker[BullMQ dispatch worker<br/>same deployable as API]
  DB[(Postgres)]
  Redis[(Redis<br/>GEO + queue + pub/sub)]
  AI[Anthropic Messages API<br/>optional]

  Browser -->|HTTPS JSON + Bearer JWT| API
  Browser -->|SSE order tracking| API
  API -->|actors, orders, offers, payment events| DB
  API -->|location pings, GEO queries, events| Redis
  API -->|enqueue when READY| Redis
  Redis -->|dispatch and expiry jobs| Worker
  Worker -->|transactional assignment| DB
  Worker -->|nearest riders and events| Redis
  Redis -->|pub/sub updates| API
  API -->|support question + get_order facts| AI
```

The API and BullMQ worker run in the same backend deployable, but dispatch is asynchronous:
the `READY` status request enqueues a job and returns without waiting for rider selection.

## Modules and data flow

1. The browser registers/signs in and receives a JWT. Role checks and order ownership are enforced by
   the API.
2. `POST /api/orders` stores an order in Postgres with a customer-scoped idempotency key. A restaurant
   can accept it only after the signed payment event records payment.
3. When the restaurant marks an order `READY`, the API enqueues a BullMQ dispatch job in Redis.
4. The worker searches Redis GEO for online riders near the restaurant, in distance order. It locks
   the order in Postgres, reserves rider capacity conditionally, creates an expiring offer, and schedules
   expiry. Expired offers release capacity and trigger another dispatch attempt.
5. Rider pings update Redis GEO and last-seen sorted sets in a single pipeline; pings are not written
   to Postgres. Redis pub/sub forwards status and location events to the SSE gateway.
6. SSE clients receive an initial snapshot and subsequent events with an ETA. Reconnecting clients get
   a fresh snapshot, so pub/sub is an update channel rather than a durable event log.
7. Support reads order/payment facts from Postgres, location from Redis, and ETA/delay classification
   from backend helpers. When configured, the model is instructed to use the `get_order` tool; a
   response without the tool-returned current status or with another order status is replaced by the
   facts-based template.

## Data model

| Entity/store | Important fields and purpose |
|---|---|
| `actors` (Postgres) | UUID, role, optional email/password hash, optional coordinates, rider `capacity` and current reserved `load`. |
| `orders` (Postgres) | Customer, restaurant, optional assigned rider, status, items/total, restaurant/dropoff coordinates, idempotency key/hash, payment and lifecycle timestamps, and `refund_due`. |
| `offers` (Postgres) | Order, rider, status, expiry, creation time. A partial unique index permits only one `PENDING` or `ACCEPTED` offer per order. |
| `webhook_events` (Postgres) | Provider event ID and order ID; the event ID primary key makes webhook processing idempotent. |
| Redis GEO `riders:geo` | Latest rider coordinates for nearby-rider search and tracking. |
| Redis sorted set `riders:seen` | Last ping timestamp; entries older than 60 seconds are treated as offline and pruned. |
| Redis BullMQ queue `dispatch` | Dispatch and delayed offer-expiry jobs. |
| Redis pub/sub channel `events` | Ephemeral order status and rider location notifications for live subscribers. |

## Consistency and concurrency

- Order transitions run in a Postgres transaction after `SELECT ... FOR UPDATE`; illegal transitions
  and unpaid acceptance are rejected.
- Dispatch rechecks the order while holding its row lock. A partial unique index is a second guard
  against multiple live offers for one order.
- Rider load is reserved with a conditional `UPDATE ... WHERE load < capacity`, so parallel orders
  cannot exceed the rider's capacity. Pending offers count as reserved capacity.
- Offer acceptance requires a pending, unexpired offer and a `READY` order. A late acceptance returns
  `409 OFFER_EXPIRED`; an expiry job releases the reservation and dispatch can continue to another rider.
- Payment signatures use the raw request body and a timestamp window. The unique event ID prevents
  webhook replays from applying payment twice.

## Trade-offs and limits

- Postgres is the source of truth for orders, transitions, reservations, and payment deduplication;
  Redis is used for high-frequency locations, queueing, and ephemeral fan-out.
- Redis GEO and one pipelined write per ping avoid a Postgres write every five seconds. A single-city
  deployment can shard the GEO/seen keys by city if the write/query rate outgrows one Redis instance.
- A two-second sweeper recovers orders or expirations if delayed queue jobs are lost. Redis pub/sub
  itself is not durable; a reconnect gets a fresh order snapshot, not every missed intermediate event.
- ETA is straight-line distance with a fixed speed and multiplier, not a road-routing service.
- An accepted order is not automatically reassigned if its rider goes offline. Multiple orders can
  consume rider capacity, but there is no multi-stop route optimization or surge pricing.
- Payment is a signed mock webhook/demo flow, not a production payment-provider integration.
