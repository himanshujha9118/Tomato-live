# Tomato Live – Order Dispatch and Live Tracking Backend

A modular TypeScript backend for food delivery order management, payment verification, asynchronous rider dispatch, and live tracking.

## Technology

- Node.js + TypeScript + Express
- PostgreSQL + Prisma
- Redis GEO + BullMQ
- JWT authentication and role-based access
- Server-Sent Events (SSE) for live order tracking
- Zod validation
- Jest + Supertest
- Docker Compose

## Prerequisites

- Node.js 20+
- npm
- Docker Desktop
- Git

## Quick start

```bash
cp .env.example .env
docker compose up -d
npm install
npx prisma generate
npx prisma migrate dev --name init
npm run dev
```

In a second terminal, run the background workers:

```bash
npm run worker
```

API: http://localhost:5000  
Health: http://localhost:5000/health  
OpenAPI JSON: http://localhost:5000/openapi.json  
Docs redirect: http://localhost:5000/docs

## Required environment settings

The provided `.env.example` includes the evaluator webhook secret and actor flag. Change JWT_SECRET before deployment. Keep `.env` out of Git.

## Main endpoints

| Method | Endpoint | Description |
|---|---|---|
| POST | `/api/auth/register` | Register customer, restaurant or rider user |
| POST | `/api/auth/login` | Login |
| POST | `/api/orders` | Create order; requires `Idempotency-Key` |
| POST | `/api/orders/:id/status` | Update legal order state |
| GET | `/api/orders/:id` | Get order |
| GET | `/api/orders/:id/track` | SSE tracking stream |
| POST | `/api/riders/:id/location` | Rider GPS ping |
| GET | `/api/riders/:id/offers` | Rider's pending offers |
| POST | `/api/riders/:id/offers/:offerId/accept` | Accept offer |
| POST | `/api/payments/webhook` | Signed payment webhook |
| POST | `/api/support/ask` | Grounded order support |
| POST | `/api/eval/actors` | Evaluation actor generation |

All protected endpoints require `Authorization: Bearer <JWT>`.

## Evaluation actors

Set `ENABLE_EVAL_ACTORS=true`. Example:

```bash
curl -X POST http://localhost:5000/api/eval/actors \
  -H "Content-Type: application/json" \
  -d '{"riders":10,"restaurants":2,"customers":5,"near":{"lat":25.3176,"lng":82.9739},"rider_capacity":2}'
```

The response returns the exact actor ID/token fields expected by the assessment. Disable this endpoint in normal production.

## Order lifecycle

`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`

Cancellation is permitted from PLACED, ACCEPTED and READY. Payment is represented separately. Restaurant acceptance is blocked until payment succeeds.

## Payment webhook signature

The signature header is:

`X-Signature: t=<unix-seconds>,v1=<hex-hmac>`

Compute HMAC-SHA256 over the exact string `<t>.<raw-request-body>` using `WEBHOOK_SECRET`. The server verifies timestamp freshness and uses timing-safe comparison. Event IDs are persisted for idempotency.

## Dispatch behavior

When an order becomes READY, the API adds a BullMQ job. A separate worker queries Redis GEO for nearby riders, checks online status and capacity, creates a 30-second offer, and schedules offer expiry. Acceptance locks offer, order and rider rows inside a serializable PostgreSQL transaction, then assigns the rider and increments active capacity in the same transaction.

Expired offers are rejected at acceptance time even if the expiry worker has not yet run. The expiry worker advances dispatch to another candidate.

## Tracking

`GET /api/orders/:id/track` is an authenticated SSE stream. It sends an initial `snapshot` event and then `tracking` events every five seconds. Example:

```js
const stream = new EventSource("/api/orders/ORDER_ID/track");
// For production, use an EventSource implementation that supports
// Authorization headers or a short-lived, scoped tracking token.
```

The current ETA uses Haversine straight-line distance and a configurable average speed. It is an estimate, not road-route navigation.

## Tests and simulator

```bash
npm test
npm run build
npm run simulate
```

Run the worker before the simulator. The simulator creates 100 riders and 200 ready orders and queues dispatch jobs. It is a load-generation starter, not a benchmark certification; inspect database assignments and worker logs after execution.

## Important engineering notes / next hardening steps

This repository is a functional assessment starter, not a claim of production certification. Before public deployment:

1. Add a transactional outbox for reliable queue publication after DB commits.
2. Use a dedicated Redis GEO location writer and periodic reconciliation for rider presence.
3. Add integration tests against real PostgreSQL and Redis for concurrent dispatch and webhook replay.
4. Add a routing provider for road-aware ETA.
5. Add a production LLM provider adapter if AI-generated responses are required. The current support module intentionally uses deterministic database-grounded responses and does not fabricate statuses.
6. Add offer decline API, restaurant/rider profile creation flows, admin operations, observability, and cleanup/retention jobs.
7. Restrict evaluation actor creation to isolated evaluation deployments.

## Architecture

```mermaid
flowchart TD
  C[Customer / Restaurant / Rider] --> API[Express API + JWT]
  API --> DB[(PostgreSQL)]
  API --> R[(Redis GEO)]
  API --> Q[BullMQ Dispatch Queue]
  Q --> W[Dispatch Worker]
  W --> DB
  W --> R
  W --> E[Offer Expiry Queue]
  E --> X[Expiry Worker]
  X --> DB
  API --> SSE[SSE Tracking Gateway]
  SSE --> R
  SSE --> DB
```

## License

For assessment and educational use.
