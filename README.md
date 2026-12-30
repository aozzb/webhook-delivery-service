# Webhook Delivery Service

A service that reliably delivers webhooks to customer-supplied URLs. It **retries
intelligently, delivers at least once, gives receivers a stable event id to drop
the occasional duplicate, and lets them verify authenticity** — the core problems
every real webhook system has to solve.

![CI](https://github.com/aozzb/webhook-delivery-service/actions/workflows/ci.yml/badge.svg)

## Live demo

> **URL: `<ADD LIVE DEMO URL HERE>`** (not deployed yet;
> [run it locally](docs/demo.md#8-run-the-public-demo-page-locally) meanwhile)

No sign-up. The page gives you a private sandbox with its own receiver:

1. Start a sandbox and publish an event: it is signed and delivered.
2. Set the receiver to **500 Error** and publish again.
3. Watch the retries back off until the delivery lands in the dead-letter queue.
4. Set the receiver back to **200 OK**.
5. Press **Replay** and see the same delivery succeed.

---

## What it does

Customers register an application, add one or more **endpoints** (destination
URLs), and **publish events**. The service fans each event out to every
subscribed endpoint and delivers it over HTTP, with:

- **At-least-once delivery** — a delivery is retried until it succeeds, fails
  permanently or runs out of attempts. A database constraint allows only one
  delivery per event and endpoint, but the same webhook can still arrive twice
  (for example if a worker crashes right after sending), so every request carries a
  stable event id to dedupe on.
- **Intelligent retries** — only transient failures (5xx, timeouts, network
  errors, 429/408) are retried, with exponential backoff + jitter; other 4xx are
  not retried, and redirects are not followed.
- **No silently dropped deliveries** — deliveries that exhaust their retries land in
  a **dead-letter queue** you can inspect and **replay**. Postgres is the source of
  truth, so the work queue is fully rebuildable from it. (One gap remains before a
  delivery exists: see [known limitations](#known-limitations).)
- **Authenticity** — every request is signed with HMAC-SHA256 over the timestamp
  and body, with replay protection; receivers verify with a shared secret.
- **Safety** — customer URLs are validated against SSRF (private/loopback/metadata
  ranges blocked), API keys are stored hashed, and secrets are never logged.

## Key features

- HMAC-SHA256 request signing + replay protection (`X-Webhook-Id/Timestamp/Signature`)
- Exponential backoff with full jitter; configurable max attempts
- Per-endpoint **circuit breaker** (closed → open → half-open), cleared by a replay
- Per-endpoint **rate limiting** and **concurrency caps**
- **Dead-letter queue** + replay endpoint and dashboard button
- **Reconciling sweeper** that closes the "delivery written but enqueue failed" gap,
  rebuilds the queue after Redis loss, and replaces jobs that BullMQ gave up on
- Idempotency keys (scoped per application)
- SSRF protection, hashed API keys, graceful shutdown
- Runs as three processes, or as **one process** for small deployments
- Optional **demo mode**: a public page with throwaway sandboxes and abuse limits
- Observability: Prometheus `/metrics`, a delivery status API, and a minimal dashboard
- Tested against **real Postgres + Redis** (not mocks), with CI and a chaos script

## Architecture

Three processes share Postgres and Redis. **Postgres is the source of truth;
Redis/BullMQ only holds the work queue, which is recoverable from Postgres.** (Redis
also holds the short-lived circuit breaker and rate-limit state.)

```mermaid
flowchart LR
  client(["Client"]) -->|"POST /events + API key"| api["API process"]
  api --> fan["validate, insert event,<br/>fan-out, create deliveries"]
  fan --> enq["enqueue job"]
  fan --- pg[("Postgres<br/>source of truth")]
  enq --> redis[("Redis / BullMQ<br/>deliveries queue")]

  redis --> worker["Worker process"]
  worker --> gate["SSRF re-check, circuit breaker,<br/>rate / concurrency limits"]
  gate --> sign["HMAC sign"]
  sign --> post["POST with 8s timeout"]
  post --> classify["classify: succeed /<br/>retry+backoff / fail / dead"]

  post -->|"signed request"| rcv(["Customer endpoint"])
  worker --- pg
  worker --- redis

  sched["Scheduler process<br/>reconciling sweeper"] -->|"re-enqueue due pending"| redis
  sched --- pg

  api -. "/metrics, /dashboard" .-> ops(["Prometheus / Browser"])
```

- **API** (`src/index.ts`, `src/routes/`) — authenticates, validates, stores the
  event, fans out to subscribed endpoints, enqueues jobs. Also serves `/health`,
  `/metrics`, the status API, and the dashboard.
- **Worker** (`src/worker/`) — consumes jobs, signs and POSTs with a hard timeout,
  records every attempt, applies the circuit breaker / limits, and drives the
  retry → dead-letter lifecycle.
- **Scheduler** (`src/scheduler/`) — a single instance that, at startup and then
  every 10 seconds, re-enqueues due `pending` deliveries that have no job, or whose
  job BullMQ gave up on (the reliability backstop).

**Delivery lifecycle:** `pending` → (`succeeded` | `failed` (permanent 4xx, redirect,
or a URL blocked by the SSRF check) | `dead` (retries exhausted)). A `dead` or
`failed` delivery can be replayed back to `pending`.

### Single process

`npm run build && npm run start:all` runs all three in one Node process
([`src/all.ts`](src/all.ts)), for hosts where three services are too much. They
share one Postgres pool and one Redis client.

- On SIGTERM or SIGINT it stops the scheduler, lets the worker finish in-flight
  deliveries, then stops the API. It forces an exit after 20 seconds, so give it a
  longer kill grace period than that (Docker's default is 10).
- The production image starts only the API by default. Run `node dist/all.js` in it
  to get all three. Migrations are in the image but are not run on startup.
- The trade-off: the parts can't be scaled or restarted separately, and a crash takes
  all three down.

### Demo mode

`DEMO_MODE=true` (with `PUBLIC_BASE_URL`) serves the page at `/demo` and turns the
service into a public sandbox:

- Each visitor gets a throwaway application whose endpoint is a built-in receiver that
  answers 200, 500, 429 or not at all. Deliveries use the normal queue, worker and
  signing, and the receiver verifies the signature.
- `POST /applications` is disabled, and only the built-in receiver URLs are accepted
  or delivered to. Existing pending deliveries to any other URL are marked `failed`.
- Abuse limits: per-IP rate limits, 10 KB request bodies, 100 events and 3 endpoints
  per sandbox, and 200 sandboxes at once. Sandboxes are deleted after 24 hours.
- Run it behind **exactly one** reverse proxy, which is where the visitor's IP is read
  from, or set `CLIENT_IP_HEADER` if the proxy provides it in its own header. Rate-limit counts are in memory, so they reset on restart and are per
  instance.

## Tech stack

TypeScript · Node.js 22 · Express · PostgreSQL 17 · Redis 7 · BullMQ · pino · zod
· prom-client · Docker Compose · Vitest + Supertest · GitHub Actions · autocannon.

## Data model

```mermaid
erDiagram
  applications ||--o{ endpoints : owns
  applications ||--o{ events : owns
  events ||--o{ deliveries : "fans out to"
  endpoints ||--o{ deliveries : targets
  deliveries ||--o{ delivery_attempts : logs
```

- **applications** — tenant; stores the **hashed** API key.
- **endpoints** — destination URL, HMAC secret, subscribed `event_types`, optional
  rate-limit / concurrency overrides, status.
- **events** — type + JSON payload + optional idempotency key, **UNIQUE
  (application_id, idempotency_key)**.
- **deliveries** — one per (event × endpoint) with **UNIQUE (event_id,
  endpoint_id)**; tracks status, attempts, and `next_attempt_at`.
- **delivery_attempts** — append-only log of each attempt (status code, latency,
  error, response snippet), including those skipped by an open circuit breaker.
- **demo_sessions** — demo mode only; links a sandbox to its application, endpoint
  and chosen receiver behaviour.

Full schema and the reasoning behind every constraint/index are in
[`migrations/`](migrations/) and [`docs/decisions.md`](docs/decisions.md).

## Project structure

```
webhook-delivery-service/
├── docker-compose.yml        # api, worker, scheduler, chaos-receiver, postgres, redis
├── Dockerfile                # multi-stage: dev (tsx watch) and prod (compiled)
├── migrations/               # node-pg-migrate SQL migrations
├── src/
│   ├── index.ts              # API process: entry point + graceful shutdown
│   ├── all.ts                # API + worker + scheduler in one process
│   ├── api.ts                # startApi(): bind the port, stop cleanly
│   ├── schemas.ts            # zod request schemas
│   ├── app.ts                # Express app: routers + middleware + error handler
│   ├── config/env.ts         # zod-validated, fail-fast environment config
│   ├── lib/
│   │   ├── db.ts             # shared pg Pool (+ error handling)
│   │   ├── redis.ts          # shared ioredis client
│   │   ├── queue.ts          # BullMQ producer (enqueueDelivery)
│   │   ├── logger.ts         # pino logger with secret redaction
│   │   ├── crypto.ts         # API key / secret generation + hashing
│   │   ├── signing.ts        # HMAC sign + verify (constant-time, replay window)
│   │   ├── ssrf.ts           # SSRF guard (private/loopback/metadata blocking)
│   │   ├── demo.ts           # demo mode: receiver URLs, per-sandbox caps
│   │   └── metrics.ts        # prom-client registry (DB-derived gauges)
│   ├── middleware/           # apiKeyAuth, zod body validation
│   ├── routes/               # health, applications, endpoints, events,
│   │                         #   deliveries, metrics, dashboard, demo, demo-page
│   ├── worker/
│   │   ├── index.ts          # worker process: entry point + graceful shutdown
│   │   ├── worker.ts         # startWorker(): the BullMQ worker
│   │   ├── processor.ts      # the delivery logic (sign, POST, classify, retry)
│   │   ├── backoff.ts        # exponential backoff + full jitter
│   │   ├── classify.ts       # retryable vs permanent
│   │   ├── circuit-breaker.ts# per-endpoint breaker (Redis)
│   │   ├── limiter.ts        # per-endpoint rate limit + concurrency (Redis)
│   │   └── repository.ts     # delivery/attempt DB state transitions
│   ├── scheduler/
│   │   ├── index.ts          # scheduler process: entry point + graceful shutdown
│   │   ├── scheduler.ts      # startScheduler(): sweep at startup, then on a timer
│   │   ├── sweeper.ts        # the reconciling sweep
│   │   └── demo-cleanup.ts   # deletes demo sandboxes after 24 hours
│   └── chaos-receiver/       # deliberately flaky receiver for testing/demos
├── tests/
│   ├── unit/                 # signing, classify, backoff, ssrf
│   ├── integration/          # publish, delivery, circuit breaker, sweeper,
│   │                         #   outbound hardening, single process, demo mode
│   └── helpers/              # test DB, receiver, worker, wait utilities
├── scripts/
│   ├── chaos-test.mjs        # end-to-end chaos test against the live stack
│   ├── load/                 # autocannon publish + delivery benchmarks
│   └── experiments/          # the failure experiments
├── docs/                     # decisions, architecture, benchmarks, demo, Q&A...
└── .github/workflows/ci.yml  # lint, typecheck, build, test (with PG + Redis)
```

## Getting started (run locally)

**Prerequisites:** [Docker Desktop](https://www.docker.com/products/docker-desktop/)
(running) and, for tests/scripts, Node.js 22+.

```bash
# 1. Copy the env template and set a Postgres password
cp .env.example .env
#    edit .env -> POSTGRES_PASSWORD=<your password>

# 2. Build and start everything (api, worker, scheduler, chaos-receiver, pg, redis)
docker compose up -d --build

# 3. Create the database schema
docker compose run --rm migrate

# 4. Verify
docker compose ps                     # all services Up; postgres/redis (healthy)
curl http://localhost:3000/health     # -> {"status":"ok", ...}
```

Stop with `docker compose down` (keeps data) or `docker compose down -v` (wipes
the database).

## Usage — try it

```bash
# Register an app (returns the API key ONCE — copy it)
curl -s -XPOST http://localhost:3000/applications \
  -H "content-type: application/json" -d '{"name":"demo"}'

KEY=whsk_...   # paste the api_key from above

# Create an endpoint subscribed to "demo.event" (points at the built-in flaky receiver)
curl -s -XPOST http://localhost:3000/endpoints \
  -H "authorization: Bearer $KEY" -H "content-type: application/json" \
  -d '{"url":"http://chaos-receiver:4000/hook","event_types":["demo.event"]}'

# Publish an event
curl -s -XPOST http://localhost:3000/events \
  -H "authorization: Bearer $KEY" -H "content-type: application/json" \
  -d '{"type":"demo.event","payload":{"orderId":1}}'
```

Then open the **dashboard** at <http://localhost:3000/dashboard>, paste your API
key, and watch deliveries retry and succeed. A full guided walkthrough (including
how to force failures and replays) is in [`docs/demo.md`](docs/demo.md).

## API reference

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/applications` | none | Register an app; returns the API key once |
| GET | `/applications/me` | API key | Current application (auth check) |
| POST | `/endpoints` | API key | Create an endpoint (url, event_types, optional throttles) |
| POST | `/events` | API key | Publish an event (type, payload, optional idempotency_key) |
| GET | `/deliveries` | API key | List deliveries (filter `?status=`) |
| GET | `/deliveries/:id` | API key | One delivery + its full attempt history |
| POST | `/deliveries/:id/replay` | API key | Re-queue a dead/failed delivery and clear the endpoint's circuit breaker |
| GET | `/health` | none | Liveness (Postgres + Redis) |
| GET | `/metrics` | none | Prometheus metrics |
| GET | `/dashboard` | none* | Minimal UI (*enter an API key in the page) |

Auth is `Authorization: Bearer <api_key>`. Malformed JSON gets a 400.

With `DEMO_MODE=true` there are also these (404 otherwise), and `POST /applications`
returns 403:

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/demo` | none | The demo page (`/` redirects here) |
| POST | `/demo/sessions` | none | Create a sandbox; returns its API key and token once (503 when 200 exist) |
| PUT | `/demo/sessions/:token/mode` | token in URL | Set the receiver to `200`, `500`, `429` or `timeout` |
| POST | `/demo/receiver/:token` | webhook signature | The built-in receiver, called by the worker |

Per-IP limits in demo mode: 10 sandboxes an hour; per minute, 60 events, 30 replays,
30 mode changes and 10 endpoints.

## Configuration

All configuration is environment variables, validated at startup
([`src/config/env.ts`](src/config/env.ts)); the app fails fast if any is invalid.
Inside Docker Compose these are set for you; defaults shown below.

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | API port |
| `LOG_LEVEL` | `info` | pino log level |
| `DATABASE_URL` | — | Postgres connection string |
| `REDIS_URL` | — | Redis connection string |
| `PG_POOL_MAX` | `10` | Max Postgres connections per process |
| `DELIVERY_TIMEOUT_MS` | `8000` | Hard timeout per outbound POST |
| `MAX_ATTEMPTS` | `6` | Attempts before a delivery is `dead` |
| `BACKOFF_BASE_MS` / `BACKOFF_CAP_MS` | `1000` / `300000` | Backoff base and cap |
| `WORKER_CONCURRENCY` | `10` | Jobs processed concurrently per worker |
| `WORKER_DRAIN_DELAY_SEC` | `5` | Seconds an idle worker blocks on Redis per poll (higher = fewer idle commands) |
| `SIGNATURE_TOLERANCE_SEC` | `300` | Replay window for signature verification |
| `ENDPOINT_RATE_LIMIT_PER_SEC` | `100` | Default per-endpoint send rate |
| `ENDPOINT_MAX_CONCURRENCY` | `20` | Default per-endpoint in-flight cap |
| `CB_FAILURE_THRESHOLD` / `CB_OPEN_MS` / `CB_HALF_OPEN_MAX` | `5` / `30000` / `1` | Circuit breaker tuning |
| `SWEEP_INTERVAL_MS` / `SWEEP_BATCH` | `10000` / `100` | Sweeper cadence and batch size |
| `SSRF_ALLOW_PRIVATE` | `false` | Dev-only: allow private IPs (so the in-cluster chaos receiver is reachable) |
| `DEMO_MODE` | `false` | Public demo: throwaway sessions with a built-in receiver, rate limits, and no other receiver URLs |
| `PUBLIC_BASE_URL` | — | This server's public URL; required when `DEMO_MODE` is `true` |
| `CLIENT_IP_HEADER` | — | Lowercase name of the header holding the visitor's IP, used by demo mode's per-IP limits (e.g. `x-real-ip`). Set it **only** behind a proxy that overwrites that header, or visitors can fake their IP. If unset, or the header isn't one valid IP, `X-Forwarded-For` from one proxy is used |

## Testing

```bash
npm install          # install dependencies (for host-run tests/scripts)
npm test             # 95 unit + integration tests (needs Postgres and Redis up)
npm run lint         # eslint
npx tsc --noEmit     # typecheck
npm run build        # compile to dist/
```

- **Unit tests** cover signing, retry classification, backoff bounds, and SSRF.
- **Integration tests** run against **real Postgres and Redis** (an isolated test
  database + Redis index), driving a **real in-process BullMQ worker** against a
  controllable receiver — covering success, retry→success, permanent-4xx,
  timeout, exhaustion→DLQ, replay, idempotency, circuit breaker recovery, the
  sweeper, redirects and oversized responses, single-process startup and shutdown,
  and demo mode's limits. Two SIGTERM tests are skipped on Windows; CI runs them.
  The demo page's own browser behaviour has no automated tests in the repo.
- **Chaos test** (`npm run chaos:test`) exercises the full running stack:
  retry→success, DLQ, replay, 100× idempotency, and tampered-body rejection.
- **CI** ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs lint →
  typecheck → build → tests with Postgres and Redis service containers.

## Benchmarks & failure experiments

Load tests ([`npm run bench:publish`](scripts/load/publish-bench.mjs),
[`bench:delivery`](scripts/load/delivery-bench.mjs)) and six failure experiments
([`npm run experiments`](scripts/experiments/run.mjs)) are reproducible, and raw
output is committed.

> **Honesty note:** all numbers are measured on a single developer laptop with the
> whole stack **and** the load generator on one machine, and the receiver is an
> in-container server on localhost — a dev-box ceiling, not a production figure.

Indicative measured results (see [`docs/BENCHMARKS.md`](docs/BENCHMARKS.md) and
[`docs/EXPERIMENTS.md`](docs/EXPERIMENTS.md) for full context and raw files):
~300+ publish requests/sec with a ~0.1–0.15s p99; worker-kill recovery in tens of
seconds with no loss; simulated Redis data loss recovered in ~1–2s via the
sweeper; persistent failure → DLQ → replay.

## Design decisions & trade-offs

Highlights (full log in [`docs/decisions.md`](docs/decisions.md)):

- **At-least-once, not exactly-once** — impossible to guarantee exactly-once across
  a network. `UNIQUE(event_id, endpoint_id)` and queue-level dedupe avoid creating
  the same delivery twice; `X-Webhook-Id` lets receivers drop a webhook that was sent
  twice. Receivers must be idempotent.
- **Postgres is the source of truth; Redis is disposable** — the sweeper rebuilds
  the queue from Postgres, so Redis loss costs no data.
- **BullMQ-native retries with full jitter** — reuse battle-tested scheduling;
  jitter prevents a thundering herd when a receiver recovers.
- **Reconciling sweeper over a transactional outbox** — simpler, and it doubles as
  Redis recovery; the trade-off is a lost enqueue self-heals within one sweep
  interval rather than instantly.
- **SHA-256 for API keys, HMAC for requests, SSRF checks at creation and delivery**
  — fast exact-match for high-entropy keys; re-checking before each POST narrows the
  DNS-rebinding window, and redirects are never followed.

### Known limitations

- `POST /events` stores the event and then its deliveries in separate statements. A
  crash in between leaves an event with no deliveries. The sweeper doesn't find it, and
  publishing again with the same idempotency key returns that event without creating
  them.
- The SSRF check and the POST resolve DNS separately, so a small rebinding window
  remains.

## Documentation

- [`docs/architecture.md`](docs/architecture.md) — diagram + trade-offs digest
- [`docs/decisions.md`](docs/decisions.md) — full design-decision log
- [`docs/BENCHMARKS.md`](docs/BENCHMARKS.md) / [`docs/EXPERIMENTS.md`](docs/EXPERIMENTS.md) — measured results
- [`docs/demo.md`](docs/demo.md) — step-by-step local demo runbook, including the public demo page
- [`docs/interview-questions.md`](docs/interview-questions.md) — 50 Q&A covering the system in depth

## Roadmap

- **Done:** the service itself, single-process mode, demo mode and the demo page.
- **Next:** deploy the demo behind HTTPS (a VPS with Nginx, or a container PaaS) and
  add its URL above.
- **Then:** close the event/deliveries gap in [known limitations](#known-limitations).

Out of scope: billing, a signup UI, and multi-region deployment.
