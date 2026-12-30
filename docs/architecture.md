# Architecture & trade-offs (README inputs)

Drop-in material for the README (which the owner writes). The Mermaid diagram
renders on GitHub.

## System diagram

```mermaid
flowchart LR
  client([Customer app]) -->|POST /events\nAPI key| api[API - Express]

  subgraph api_proc[API process]
    api --> validate[zod validate + auth]
    validate --> insert[(insert event)]
    insert --> fanout[fan-out to subscribed endpoints]
    fanout --> createdel[create deliveries\nON CONFLICT DO NOTHING]
    createdel --> enqueue[enqueue job]
  end

  enqueue --> redis[(Redis / BullMQ\ndeliveries queue)]
  pg[(Postgres\nSOURCE OF TRUTH)]
  insert --- pg
  createdel --- pg

  redis --> worker[Worker]
  subgraph worker_proc[Worker process]
    worker --> ssrf{SSRF re-check}
    ssrf -->|blocked| failed[mark failed]
    ssrf -->|ok| breaker{circuit breaker\nopen?}
    breaker -->|open| fastfail[fast-fail attempt]
    breaker -->|closed/half| limit{rate / concurrency\nok?}
    limit -->|throttled| delay[reschedule - no attempt used]
    limit -->|ok| sign[HMAC-SHA256 sign\ntimestamp + body]
    sign --> post[POST with 8s timeout\nredirects not followed]
    post --> classify{response}
    classify -->|2xx| ok[mark succeeded]
    classify -->|3xx or permanent 4xx| failed
    classify -->|5xx, 408, 429, timeout,\nnetwork error| retry[backoff + jitter\nor mark dead]
    fastfail --> retry
  end

  post -->|signed request + X-Webhook-Id| receiver([Customer endpoint])
  worker --- pg
  worker --- redis

  sched[Scheduler\nreconciling sweeper] -->|enqueue due pending with\nno job or a failed job| redis
  sched --- pg

  api -. /metrics .-> prom([Prometheus])
  api -. /dashboard .-> ui([Browser])
  api -. /deliveries/:id .-> ui
```

The three processes can also run as one (`npm run start:all`,
[src/all.ts](../src/all.ts)), with the same code and flow. In demo mode the customer
endpoint is a receiver inside the API itself, so on shutdown the worker finishes its
in-flight deliveries before the API stops listening.

## Trade-offs digest

A condensed version of [decisions.md](./decisions.md) — the choices worth
explaining:

- **At-least-once, not exactly-once.** Across a network you cannot guarantee
  exactly-once, so a webhook can be sent twice, e.g. when a worker crashes between
  the POST and recording it. A `UNIQUE(event_id, endpoint_id)` row and a
  `jobId`-deduped queue avoid creating the same delivery twice, and a stable
  `X-Webhook-Id` header lets receivers dedupe the rest. Trade-off: receivers must be
  idempotent.
- **Postgres is the source of truth; Redis is disposable.** The queue can be
  rebuilt from Postgres by the sweeper. Trade-off: a little duplicated state and
  a sweep interval of recovery latency, in exchange for surviving Redis loss
  (proven in the experiments).
- **BullMQ-native retries with full jitter.** Reuses battle-tested scheduling;
  jitter avoids a thundering herd when a downed receiver recovers. Trade-off: the
  processor must throw only on retryable errors and return on permanent ones (4xx,
  redirects, blocked URLs) — one disciplined rule.
- **Circuit breaker that still consumes an attempt when open.** Protects a down
  receiver and saves the worker the timeout wait, while still letting a
  permanently-dead endpoint march to the DLQ. Trade-off: deliveries can use up
  attempts without a real request while the breaker is open.
- **Replay clears the endpoint's breaker.** Someone replaying believes the receiver
  is fixed, so the replay is sent right away. (Experiment 2b was recorded before this
  change and shows the old cooldown wait.) Trade-off: if the receiver is still down,
  it takes 5 more failures to open the breaker again.
- **Reconciling sweeper over a transactional outbox.** Simpler, and it doubles as
  Redis-recovery. It also replaces jobs that BullMQ marked failed while the delivery
  is still pending, with a fresh attempt budget. Trade-off: a lost enqueue self-heals
  within about one sweep interval rather than instantly. It works from delivery rows, so
  it can't help if publish crashes after storing the event but before creating them.
- **One process as an option.** `start:all` fits small hosts. Trade-off: no separate
  scaling, and a crash takes down all three parts.
- **SHA-256 for API keys, HMAC for requests, SSRF checks at creation and
  delivery.** Fast exact-match for high-entropy keys; replay-protected signatures;
  re-checking at POST time narrows DNS rebinding, and redirects are never followed
  because their target hasn't been checked. Trade-offs: a small rebinding window
  remains (the check and the POST resolve separately), and a dev bypass
  (`SSRF_ALLOW_PRIVATE`) is needed so the in-cluster test receiver is reachable.
- **Demo mode only delivers to itself.** Anonymous visitors can't aim the worker at
  anyone else. Trade-off: endpoints with other URLs stop working while it is on.
- **Metrics derived from Postgres at scrape time.** Correct across the API and
  worker processes without cross-process counter plumbing. Trade-off: a few COUNT
  queries per scrape.

## Measured numbers

See [BENCHMARKS.md](./BENCHMARKS.md) and [EXPERIMENTS.md](./EXPERIMENTS.md). All
numbers are dev-box, localhost, in-container receiver — a ceiling for comparison,
not a production figure.
