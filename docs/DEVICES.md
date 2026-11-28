# Device monitoring (Phase 2)

NetPulse polls switches, access points and servers over SNMP, measures reachability and latency, stores one `DeviceSample` row per poll, and raises alerts through the existing alert-rule and webhook pipeline.

## Data model

| Model | Purpose |
|---|---|
| `Device` | One monitored target per project. Holds the SNMP target (`host`, `snmp_port`, `snmp_version`), the encrypted credential (`snmp_secret_encrypted`), the schedule (`poll_interval_seconds`, `next_poll_at`), the poller lease (`lease_owner`, `lease_expires_at`) and a denormalised last state (`last_sample_at`, `last_reachable`, `last_latency_ms`, `last_error`). Soft-deleted via `deleted_at`. Unique on `(project_id, host, snmp_port)`. |
| `DeviceSample` | Append-only telemetry: `reachable`, `uptime_seconds` (sysUpTime in whole seconds), `if_oper_status` (`{ "<ifIndex>": "up" | "down" | ... }`), `latency_ms`, `packet_loss_pct`, `error`. `BigInt` id, unique on `(device_id, ts)` so re-delivered batches are idempotent. Pruned by the retention job with the project's other telemetry. |

Credentials are AES-256-GCM encrypted with `CHECKIN_ENCRYPTION_KEY` (the same key ring as check-in tokens, see `apps/api/src/lib/checkin-secrets.ts`). `pnpm --filter api checkin-reencrypt -- --apply` re-encrypts devices after a key rotation. The API never returns the secret; the dashboard treats the secret fields as write-only.

## Poller

```
pnpm --filter api device-poller            # loop
pnpm --filter api device-poller -- --once  # one tick
```

Each tick:

1. **Claim** up to `NETPULSE_POLLER_BATCH` due devices with `SELECT ... FOR UPDATE SKIP LOCKED` and set a lease (`NETPULSE_POLLER_LEASE_MS`). Several poller instances can run at once; a crashed worker's devices become claimable when its lease expires.
2. **Probe** each device with bounded concurrency (`NETPULSE_POLLER_CONCURRENCY`): an SNMP `sysUpTime` GET plus an `ifOperStatus` walk (`net-snmp`, pure JS), and a latency probe. Both run with `Promise.allSettled`, so one hanging target never blocks the batch.
3. **Store** all samples in one `insertDeviceSamples` call (the single write seam Phase 4 replaces with a Redis Stream), update each device's `last_*` columns, release the leases and advance `next_poll_at`.
4. **Heartbeat** `ScheduledJobHeartbeat(job = "device-poller")`; the dashboard shows a warning banner when it is stale.
5. Optionally (`NETPULSE_DEVICE_RULES_EVALUATE_ON_POLL=true`) evaluate alert rules immediately for projects where a device flipped between reachable and unreachable.

A device is **reachable** when SNMP answered or the latency probe connected. The error column records what failed (`snmp: ...; latency: ...`) with credentials redacted from logs.

### Latency probe

Raw ICMP needs root or admin rights and native modules, so the default is a **TCP connect probe** (`NETPULSE_LATENCY_PROBE=tcp`) against `latency_tcp_port`, falling back to 22 for switches and servers and 80 for access points. A refused connection still counts as reachable (the host answered); only timeouts count as loss. `NETPULSE_LATENCY_PROBE=ping` shells out to the OS `ping` binary instead and parses the summary line on Windows, Linux and macOS.

## API

All management routes live under `/api` and use the dashboard session plus `X-Project-Id`. Owners and editors can write; viewers can read.

| Route | Notes |
|---|---|
| `GET /project/devices` | `{ devices, canEdit, poller: "ok" \| "unavailable", limit }` |
| `POST /project/devices` | Body: `name`, `host`, `type` (`SWITCH`/`AP`/`SERVER`), `snmpVersion`, `snmpPort`, `community` or `v3 { user, level, authProtocol, authKey, privProtocol, privKey }`, `pollIntervalSeconds` (15–3600), `latencyTcpPort`, `enabled`. 409 on duplicate host/port or plan limit (`maxDevicesPerProject`). |
| `GET /project/devices/:id` | Includes `uptime_24h_pct`. |
| `PATCH /project/devices/:id` | Omitting credential fields keeps the stored secret. Changing the SNMP family (v1/v2c ↔ v3) requires new credentials. |
| `DELETE /project/devices/:id` | Soft delete. |
| `POST /project/devices/:id/poll-now` | Sets `next_poll_at = now`. |
| `GET /project/devices/:id/samples?from&to&bucket` | Up to 7 days, default last 24 h. With `bucket` (seconds, ≥ 15) rows are downsampled in SQL (`avg` latency/loss, `bool_and` reachable). |
| `GET /project/devices/:id/interfaces` | Latest `ifOperStatus` map. |
| `POST /ingest/device-samples` | API-key authenticated (`tt_live_...`). `{ samples: [{ deviceId, ts?, reachable, uptimeSeconds?, ifOperStatus?, latencyMs?, packetLossPct?, error? }] }`, max 500. Every `deviceId` must belong to the key's project. Meters ingest units. Used by remote agents and the Phase 4 load test. |

Hosts are validated as IPv4/IPv6 literals or RFC 1123 hostnames. In production (`NODE_ENV=production`) loopback and link-local targets are refused unless `NETPULSE_ALLOW_PRIVATE_TARGETS=true`.

## Alert conditions

Two new condition types join the scheduled evaluator (`pnpm --filter api alert-rules-evaluator`) and can be combined with any other condition:

```json
{ "type": "DEVICE_UNREACHABLE", "deviceIds": null, "consecutiveSamples": 2 }
{ "type": "DEVICE_LATENCY", "deviceIds": ["<uuid>"], "thresholdMs": 150, "windowMinutes": 15, "aggregate": "p95" }
```

`deviceIds: null` means every enabled device in the project. `DEVICE_UNREACHABLE` fires when a device's last N samples were all unreachable; `DEVICE_LATENCY` when the window `avg` or `p95` of `latency_ms` is at or above the threshold. Alert links open `/dashboard/devices?device=<id>`. The dashboard shows these conditions on existing rules; authoring them in the rule editor is tracked for a later phase, so create them through the API for now.

## Dashboard

`/dashboard/devices`: table with status dot (up / down / pending / disabled), type, host, latency, last seen; expand a row for a 24 h latency chart with unreachable periods shaded; interfaces panel; add/edit form with an SNMP version switch (community vs v3 fields); poll now, enable/disable, delete. Rows update live over a WebSocket (below); the page falls back to a 30 s poll whenever the feed is offline.

## Live updates (Phase 3)

```
browser ──POST /api/ws-ticket (Next route, forwards the HttpOnly session cookie)──▶ API POST /api/ws-ticket
browser ◀── { ticket, url } ──
browser ──GET ws(s)://api/ws/devices?ticket=…──▶ API: redeem ticket once, subscribe project ──▶ frames
```

- `insertDeviceSamples` publishes one `device.sample` event per stored row **after commit** on the process-wide `SampleEventBus` (`apps/api/src/lib/sample-events.ts`). Outside tests the bus is `PostgresSampleEventBus` (`sample-events-postgres.ts`): publishers call `pg_notify('netpulse_samples', json)` and each API instance holds one `LISTEN` connection that fans payloads out to its sockets. That is what lets the separate poller process drive the dashboard; it also already works across several API instances. `NETPULSE_SAMPLE_BUS=memory` keeps everything in one process. Phase 4 may swap in Redis pub/sub behind the same interface.
- `POST /api/ws-ticket` (session + `X-Project-Id`, owners/editors/viewers alike) returns a single-use, 60 s ticket bound to the user, project and session expiry. The dashboard calls it through `app/api/ws-ticket/route.ts`, so the session cookie never reaches browser JavaScript.
- `GET /ws/devices?ticket=…` upgrades, redeems the ticket, streams `{ type: "ready" }` then `device.sample` frames for that project, pings every 25 s, caps sockets per user (`NETPULSE_WS_MAX_CONNECTIONS_PER_USER`, default 5) and closes when the session expires. Close codes: `4401` invalid ticket, `4429` too many connections, `4440` session expired. The socket is receive-only; client frames are ignored.
- Dashboard hook `lib/use-device-stream.ts` reconnects with exponential backoff (1 s to 30 s) and a fresh ticket each time; `DevicesClient` merges frames into the table, ignoring frames older than the row's `last_sample_at`.
- Env: `NETPULSE_WS_ENABLED=false` disables both routes; `NETPULSE_WS_TICKET_TTL_MS`; dashboard `NEXT_PUBLIC_NETPULSE_WS_URL` when the browser reaches the API through a different host than the dashboard server (defaults to `API_URL` with `ws(s)://`). Reverse proxies must forward `Upgrade`/`Connection` headers on `/ws/`.

Verify: run API + poller, open Devices in two tabs, click **Poll now** on a device; both tabs update without a fetch (Network tab shows one `101` WebSocket per tab).

## Local demo without hardware

Add an SNMP simulator to `docker-compose.yml` (already included under the `demo` profile):

```
docker compose --profile demo up -d
```

Then add a device with host `127.0.0.1`, port `1161`, community `public`. A bogus host such as `10.255.255.1` goes red after two polls; pair it with a `DEVICE_UNREACHABLE` rule and a webhook destination to see the full alert path.
