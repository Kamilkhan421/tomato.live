# Tomato Live

Order dispatch and live tracking backend. Fastify, Postgres, Redis (GEO, pub/sub, BullMQ), SSE.

## Local setup

Requirements: Docker Compose v2 and Node.js 20 or newer. Start the API and its local Postgres and
Redis services with:

```sh
docker compose up --build
```

The API is at `http://localhost:3000` and OpenAPI/Swagger UI is at `/docs`. To run the UI locally,
start `python -m http.server 8080` from `web/`; Compose already allows `http://localhost:8080`.
[`.env.example`](./.env.example) lists the supported settings and safe local placeholders; Compose
uses its own local-only values and does not load that file automatically. Never use the example
`JWT_SECRET` or local database credentials in a public deployment.

To run tests, install dependencies with `npm ci` and provide `DATABASE_URL`, `REDIS_URL`, and
`JWT_SECRET` in the shell where `npm test` runs. Tests require a disposable Postgres database and
Redis instance; they do not automatically load `.env.example`.

Run the load simulator with `npm run simulate` (default: 100 riders and 200 orders; use
`ORDERS=300` to change the order count).

## Deploy
Build the Dockerfile. Provide Postgres and Redis (6.2+, eviction `noeviction`). Set `DATABASE_URL`,
`REDIS_URL`, and a strong, randomly generated `JWT_SECRET`. For the evaluation hooks, set
`WEBHOOK_SECRET=whsec_aiopen_r2_test` and `EVAL_ENABLED=true`. Set `FRONTEND_ORIGINS` to the exact,
comma-separated browser origins (the current frontend is `https://tomatolive-web.vercel.app`).
Set `MOCK_PAYMENTS_ENABLED=true` only when using the demo checkout; it is not a real payment
integration. Optional: `ANTHROPIC_API_KEY` (without it support answers use a template),
`ADMIN_EMAIL`, and `ADMIN_PASSWORD`. Tables are created on start.

## Vercel frontend
The static role-based UI is in `web/`. Import the repository into Vercel with Root Directory `web`;
the build runs `npm run build` and outputs `dist`. Set the Vercel build environment variable
`TOMATO_API_BASE_URL` to the deployed API base URL. Add the exact Vercel origin to the backend's
`FRONTEND_ORIGINS` setting and redeploy/restart the API. Add preview origins too if you use them.
For local frontend testing, run `python -m http.server 8080` from `web/` and allow
`http://localhost:8080`.

The UI covers customer registration/orders/tracking/support, restaurant order status updates, and rider
offers/location/status updates. Restaurant accounts are listed by ID because the backend has no restaurant
name field. The demo payment button is available only when `MOCK_PAYMENTS_ENABLED=true`.

## Test logins

There are no shared or pre-seeded email/password accounts. Use **Create account** in the UI to register
a customer, restaurant, or rider. Admin accounts cannot self-register; bootstrap one with
`ADMIN_EMAIL` and `ADMIN_PASSWORD` before starting the service.

For API evaluation, enable `EVAL_ENABLED` and call `POST /api/eval/actors`. It returns actor IDs and
Bearer tokens for the requested customers, restaurants, and riders; these are API test credentials,
not email/password logins. Example request body:

```json
{
  "riders": 1,
  "restaurants": 1,
  "customers": 1,
  "near": { "lat": 12.9716, "lng": 77.5946 },
  "rider_capacity": 2
}
```

Keep returned tokens private. Disable `EVAL_ENABLED` when the public evaluation hooks are no longer
needed.

## API
- `POST /api/auth/register` and `POST /api/auth/login` for customer, restaurant, and rider accounts.
- `GET /api/restaurants` (customer token) and `GET /api/orders` (current actor's recent orders)
- `POST /api/orders` with `Idempotency-Key`: `{"restaurant_id", "items"?: [{"name","qty","price"}], "total"?, "delivery_location"?: {"lat","lng"}}`.
  Total is the priced items, else `total`, else 100. Location defaults to the customer's.
- `POST /api/orders/:id/status`: `{"status"}`
- `GET /api/orders/:id`: the authorized actor's order details.
- `POST /api/riders/:id/location`: `{"lat","lng"}`
- `GET /api/riders/:id/offers` returns `{"offers":[{"offer_id","order_id",...}]}`
  and `POST /api/riders/:id/offers/:offerId/accept`
- `GET /api/orders/:id/track`: SSE events `snapshot`, `status`, `location`, `payment`, each with `eta_seconds`.
  Auth by Bearer header or `?token=`.
- `POST /api/payments/webhook`: accepts `{"id","type":"payment.succeeded","data":{"order_id","amount"}}`.
  Sign the raw body with HMAC-SHA256 using `WEBHOOK_SECRET` over `<unix-seconds>.<raw-body>` and send
  `X-Signature: t=<unix-seconds>,v1=<hex-digest>`. Timestamps outside five minutes are rejected;
  event IDs are processed idempotently.
- `POST /api/eval/actors`: test actors and tokens; only registered when `EVAL_ENABLED=true`. Returns
  arrays of `{id, token}` actors (riders also include `capacity`).
- `POST /api/support/ask`: `{"question", "order_id"?}`; answers use the order's live rider location when available, otherwise clearly state whether a rider is assigned.
- `POST /api/orders/:id/mock-payment` (demo only, when enabled); never expose the webhook signing secret to the browser.
- Errors: `{"error": {"code", "message", "details"?}}`

## Feature status

| Area | Status |
|---|---|
| Auth, role checks, validation, and consistent errors | Implemented |
| Order state machine, idempotent creation, and signed/idempotent payment webhook | Implemented |
| Redis rider locations, 60-second offline cutoff, and queued dispatch | Implemented |
| Capacity-aware rider offers, expiry/retry, and parallel-dispatch safeguards | Implemented |
| SSE tracking with status/location snapshots and ETA | Implemented |
| Grounded support answers and delay classification | Implemented; Anthropic integration is optional |
| Real payment processing | Not implemented; checkout is a mock for demos/evaluation |
| Road-network ETA and route optimization | Not implemented; see known limits below |

## AI usage log

| Use | Implementation and data handling |
|---|---|
| Customer support (`POST /api/support/ask`) | If `ANTHROPIC_API_KEY` is set, the configured Anthropic model receives the customer's question and the `get_order` tool result: order ID/status, payment and rider-assignment facts, latest rider coordinates when available, ETA, and deterministic delay reason. |
| Grounding and fallback | The model is instructed to call the exact tool name `get_order`. An answer is accepted only if it includes the tool-returned current status and does not name another order status; otherwise the API returns a facts-based template. Without a key or on provider failure, the template is used. The response identifies `source` as `model` or `template`. |
| Ops delay classification | `GET /api/admin/delays` classifies delays from stored timestamps in application code; it does not call the model. |

Support requests and model usage are not persisted as an AI audit log. Do not send sensitive free text in support questions.

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the module diagram, data model, and design trade-offs.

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
- Riders may carry multiple orders up to capacity, but there is no route optimisation or batching logic.
- A status event can be missed if Redis pub/sub drops; reconnecting sends a fresh snapshot.
