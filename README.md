# Tomato Live

Order dispatch and live tracking backend. Fastify, Postgres, Redis (GEO, pub/sub, BullMQ), SSE.

## Run
    docker compose up --build        # http://localhost:3000, API docs at /docs
    npm test                         # needs local Postgres and Redis, use a disposable database
    npm run simulate                 # 100 riders, 200 orders (ORDERS=300 to change)

## Deploy
Build the Dockerfile. Provide Postgres and Redis (6.2+, eviction `noeviction`). Set `DATABASE_URL`,
`REDIS_URL`, `JWT_SECRET`, `WEBHOOK_SECRET=whsec_aiopen_r2_test`, `EVAL_ENABLED=true`,
`FRONTEND_ORIGINS` to the exact comma-separated browser origins, and `MOCK_PAYMENTS_ENABLED=true`
only when using the demo checkout. The demo checkout is not a real payment integration.
Optional: `ANTHROPIC_API_KEY` (without it support answers use a template), `ADMIN_EMAIL`, `ADMIN_PASSWORD`.
Tables are created on start.

## Vercel frontend
The static role-based UI is in `web/`. Import the repository into Vercel with Root Directory `web`;
the build runs `npm run build` and outputs `dist`. Set the Vercel build environment variable
`TOMATO_API_BASE_URL` to the deployed API base URL. Add the exact Vercel origin (for example
`https://tomato-live.vercel.app`) to the backend's `FRONTEND_ORIGINS` setting and restart the API.
Add preview origins too if you use them. For local frontend testing, run `python -m http.server 8080`
from `web/` and allow `http://localhost:8080`.

The UI covers customer registration/orders/tracking/support, restaurant order status updates, and rider
offers/location/status updates. Restaurant accounts are listed by ID because the backend has no restaurant
name field. The demo payment button is available only when `MOCK_PAYMENTS_ENABLED=true`.

## API
- `POST /api/auth/register` and `POST /api/auth/login` for customer, restaurant, and rider accounts.
- `GET /api/restaurants` (customer token) and `GET /api/orders` (current actor's recent orders)
- `POST /api/orders` with `Idempotency-Key`: `{"restaurant_id", "items"?: [{"name","qty","price"}], "total"?, "delivery_location"?: {"lat","lng"}}`.
  Total is the priced items, else `total`, else 100. Location defaults to the customer's.
- `POST /api/orders/:id/status`: `{"status"}`
- `POST /api/riders/:id/location`: `{"lat","lng"}`
- `GET /api/riders/:id/offers` and `POST /api/riders/:id/offers/:offerId/accept`
- `GET /api/orders/:id/track`: SSE events `snapshot`, `status`, `location`, `payment`, each with `eta_seconds`.
  Auth by Bearer header or `?token=`.
- `POST /api/support/ask`: `{"question", "order_id"?}`; answers use the order's live rider location when available, otherwise clearly state whether a rider is assigned.
- `POST /api/orders/:id/mock-payment` (demo only, when enabled); never expose the webhook signing secret to the browser.
- Errors: `{"error": {"code", "message", "details"?}}`

## Rules
| From | To | Who |
|---|---|---|
| PLACED | ACCEPTED (paid only) | restaurant |
| PLACED | CANCELLED | customer, restaurant |
| ACCEPTED | READY, CANCELLED | restaurant |
| READY | PICKED_UP | assigned rider |
| READY | CANCELLED | restaurant |
| PICKED_UP | DELIVERED | assigned rider |

Admin may make any legal transition. A cancelled paid order is marked `refund_due`.
A replayed webhook returns 200 with `duplicate: true` and changes nothing.

## Design
**No double assignment.** Every change locks the order row. A partial unique index allows one
PENDING or ACCEPTED offer per order. Capacity is reserved with `load = load + 1 WHERE load < capacity`
when the offer is made, so pending offers count.

**Late accept.** Accept succeeds only if the offer is PENDING and unexpired; otherwise 409 `OFFER_EXPIRED`.
A delayed job expires offers and a 2 s sweeper covers lost jobs and orders waiting for a rider.

**Location writes.** One Redis pipeline per ping, no Postgres writes. 10,000 riders at 5 s is about
2,000 pings/s. Beyond one Redis, shard keys by city.

## Known limits
- An accepted order is not reassigned if its rider goes offline.
- ETA is straight-line distance x 1.3 at a fixed speed, not road routing.
- Two orders can go to one rider up to capacity, but there is no route optimisation.
- A status event can be missed if Redis pub/sub drops; reconnecting sends a fresh snapshot.
