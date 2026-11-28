# Horizontal scale (Phase 4)

Goal: accept samples from 10,000 devices every 30 seconds through more than one API instance, without the request path waiting on Postgres.

```
poller / POST /ingest/device-samples ──XADD──▶ netpulse:samples (Redis Stream, MAXLEN ~1M)
                                                      │  consumer group "writers"
                                  run-sample-writer ◀─┘  XREADGROUP COUNT 500 BLOCK 1000 → one createMany + last_* update → XACK
                                                      └─ pg_notify('netpulse_samples') → every API instance → WebSocket clients
api-1 ─┐
api-2 ─┘  Nginx least_conn on :8080 (HTTP + WebSocket upgrade)
```

## Pieces

| Piece | Where | Notes |
|---|---|---|
| Sample sink | `apps/api/src/lib/sample-sink.ts` | `NETPULSE_SAMPLE_SINK=postgres` (default) inserts synchronously; `redis` does one `XADD` per sample and returns. The poller and the agent-ingest route both go through `storeDeviceSamples`. |
| Stream writer | `apps/api/src/lib/sample-writer.ts`, `pnpm --filter api sample-writer` | Member of consumer group `writers`. Reads up to `NETPULSE_WRITER_BATCH` entries, inserts them in one `createMany`, updates each device's `last_*` columns, then `XACK`s. ACK happens after the commit, and `DeviceSample` is unique on `(device_id, ts)`, so a redelivery after a crash is a no-op. Stale pending entries from a dead consumer are reclaimed with `XPENDING` + `XCLAIM` (works on Redis 5; no `XAUTOCLAIM` needed). Malformed entries are ACKed and counted so they never block the stream. Run several writers to scale. Heartbeat row `sample-writer`. |
| Live fan-out | `apps/api/src/lib/sample-events-postgres.ts` | Unchanged from Phase 3: the writer publishes with `pg_notify`, each API instance `LISTEN`s, so every instance's sockets see every sample. |
| Shared tickets | `apps/api/src/lib/ws-tickets-redis.ts` | With `REDIS_URL` set, WebSocket tickets live in Redis (`SET PX`, atomic get-and-delete via Lua), so a ticket issued by api-1 redeems on api-2. |
| Load balancer | `deploy/nginx.conf` | `least_conn` across two upstreams, WebSocket upgrade headers on `/ws/`, upstream address in the access log so traffic split is visible. |
| Compose profile | `docker-compose.yml` (`--profile scale`) | `redis`, `api-1`, `api-2`, `sample-writer`, `device-poller`, `nginx` on `127.0.0.1:8080`. |
| Load test | `apps/api/scripts/seed-load-devices.ts`, `load/k6-devices.js` | Seeds a "Load Test" project with 10,000 disabled devices (the poller ignores them) plus an ingest key, then k6 reports every device once per 30 s cycle, 100 per request, through Nginx. |

## Running it

With Docker:

```
docker compose --profile scale up --build
# dashboard: API_URL=http://localhost:8080  NEXT_PUBLIC_NETPULSE_WS_URL=ws://localhost:8080
```

Without Docker (what produced the numbers below, on Windows with portable binaries and no admin rights):

```
redis-server --port 6379                                   # any Redis >= 5
set REDIS_URL=redis://127.0.0.1:6379  NETPULSE_SAMPLE_SINK=redis
PORT=3001 pnpm --filter api exec tsx src/index.ts          # api-1
PORT=3002 pnpm --filter api exec tsx src/index.ts          # api-2
pnpm --filter api sample-writer
pnpm --filter api device-poller
nginx -p <dir> -c nginx.conf                               # deploy/nginx.conf with upstreams 127.0.0.1:3001 / :3002, listen 8080
pnpm --filter api seed:load-devices                        # writes load/devices.json and load/k6.env (gitignored; contains the key)
k6 run --env API_URL=http://localhost:8080 --env API_KEY=... --env DURATION=3m load/k6-devices.js
```

Two pitfalls met while producing the numbers:

- Point `DATABASE_URL` at `127.0.0.1`, not `localhost`. Node resolves `localhost` to `::1` first; when Postgres listened only on IPv4 the poller's reconnect after a pool recycle hung in `SYN_SENT` and every tick failed with "Unable to start a transaction in the given time". Alternatively start Postgres with `listen_addresses=127.0.0.1,::1`.
- Do not restart an API instance right before a measured run. Nginx marks a refused upstream down for 10 s and answers `502 no live upstreams` meanwhile; the first baseline attempt had 13 such requests and was discarded.

## Results (2026-11-28, one laptop: Postgres 16.6, Redis 5.0.14, Node 24, k6 2.4)

Both runs: 10,000 devices, 100 samples per request, 3.33 requests/s, through Nginx to two API instances. Same machine also ran Postgres, Redis, the writer, the poller and k6 itself, so absolute numbers are conservative.

| Sink | Requests | Samples | Failed | Accept latency avg | median | p95 | max |
|---|---|---|---|---|---|---|---|
| Postgres (synchronous insert) | 400 | 40,000 | 0 | 167.4 ms | 94.1 ms | 168.8 ms | 4420.9 ms |
| Redis Stream + writer | 600 | 60,000 | 0 | 21.6 ms | 16.0 ms | 58.6 ms | 81.9 ms |

Redis-sink run evidence:

- `XLEN netpulse:samples` = 60,012 after the run, `XPENDING ... writers` = 0, and `SELECT count(*) FROM "DeviceSample"` over the run window = 60,012: every accepted sample reached Postgres and nothing was left unacknowledged.
- Writer batches: lag between a sample arriving in the stream and its insert stayed within 148 ms worst case (`lagMs` in the writer log), typically under 10 ms; each 99-sample batch inserted in about 90 ms.
- Nginx access log over the run window: 150 requests to `127.0.0.1:3001`, 150 to `127.0.0.1:3002`.
- Two dashboard tabs stayed live through Nginx during the run, with tickets issued by one instance redeemed by the other.

### What the bottleneck was

The synchronous path runs one transaction per request: a `createMany` plus one `UPDATE "Device"` per distinct device in the batch (100 statements), and every API instance competes for the same rows and the same connection pool. Latency scales with batch size and with how many instances are inserting at once. The stream path turns the request into one `XADD` per sample (sub-millisecond each, pipelined) and moves the Postgres work to a single writer that inserts whole batches with one statement, so API latency no longer depends on database contention and extra writers add insert throughput without touching the API.

### Reading a run

- k6 `http_req_duration p(95)` is the API accept latency; `http_req_failed` must stay near 0 (`429` means `RATE_LIMIT_INGEST_MAX` is too low for the test; `502` with "no live upstreams" in `error.log` means Nginx marked an instance down, usually because it was restarted during the run).
- Writer log lines `{"read","inserted","acked","lagMs","ms"}`: `lagMs` growing run over run means the writer cannot keep up; start a second `sample-writer`.
- `redis-cli XLEN netpulse:samples` stays bounded by `NETPULSE_SAMPLE_STREAM_MAXLEN`; `XPENDING netpulse:samples writers` should be 0 shortly after the run.
- Postgres: `SELECT count(*) FROM "DeviceSample" WHERE ts > now() - interval '5 minutes'` equals samples sent.
