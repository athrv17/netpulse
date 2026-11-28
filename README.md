# NetPulse

Self-hosted network device monitoring. NetPulse polls switches, access points, and servers over SNMP, evaluates alert rules against what it sees, delivers alerts to webhooks, and shows everything on a live multi-tenant dashboard.

> Status: all five phases are complete: platform foundation, SNMP device monitoring, live WebSocket updates, horizontal-scale ingestion load-tested with 10,000 simulated devices, and an AI assistant with z-score anomaly detection and generated incident summaries (works with a free local Ollama or any OpenAI-compatible endpoint). See the [roadmap](#roadmap) and [docs/NETPULSE-PLAN.md](docs/NETPULSE-PLAN.md).

## What is in the box

| Piece | Path | Notes |
|---|---|---|
| API | `apps/api` | Fastify 5 + Prisma 6 on PostgreSQL 16. SNMP device poller, device and sample routes, ingest endpoints, org/project/API-key multi-tenancy, OWNER/EDITOR/VIEWER roles, alert rules, Postgres-backed webhook delivery queue, retention job, read-only MCP server. See [docs/DEVICES.md](docs/DEVICES.md). |
| Dashboard | `apps/dashboard` | Next.js 15 (App Router) with Tailwind, SWR and Recharts. Devices, overview, errors, events, sessions, check-ins, alerts, settings. |
| SDKs | `packages/telemetry-core`, `packages/telemetry-node` | `@netpulse/core` (browser / framework-agnostic) and `@netpulse/node` for remote agents. |
| Self-host | `selfhost/`, `Dockerfile`, `docker-compose.yml` | Docker images for API and dashboard; compose file for local Postgres. |

## Stack

TypeScript end to end. Fastify, Prisma, PostgreSQL, Next.js/React, Tailwind, Vitest, pnpm workspaces, Docker.

## Quick start

Requirements: Node 20+, pnpm 9, Docker (for Postgres).

```bash
git clone https://github.com/athrv17/netpulse.git
cd netpulse
pnpm install

# 1. Database
docker compose up -d

# 2. Config
cp apps/api/.env.example apps/api/.env
cp apps/dashboard/.env.example apps/dashboard/.env
# For the first account, set NETPULSE_ALLOW_REGISTRATION=true in apps/api/.env

# 3. Schema
pnpm db:migrate

# 4. Run (two terminals)
pnpm dev:api        # http://localhost:3001
pnpm dev:dashboard  # http://localhost:3000
```

Open http://localhost:3000, register, create an organization and a project, then generate an API key under Settings.

Useful scripts:

```bash
pnpm lint                               # eslint across apps and packages
pnpm test                               # API + dashboard + SDK unit tests (no DB needed)
pnpm --filter api retention             # prune old data per project retention
pnpm --filter api alert-rules-evaluator # evaluate scheduled alert conditions once
pnpm --filter api alert-webhook-worker  # drain the webhook delivery queue
pnpm --filter api device-poller         # poll SNMP devices (add -- --once for a single tick)
pnpm --filter api sample-writer         # drain the Redis sample stream into Postgres (NETPULSE_SAMPLE_SINK=redis)
pnpm --filter api seed:load-devices     # seed 10,000 simulated devices + API key for the k6 load test
pnpm load:k6                            # k6 run load/k6-devices.js (see docs/SCALE.md)
pnpm db:studio                          # Prisma Studio
```

### If you are behind a corporate proxy

Prisma downloads its query engine at install time. On networks that re-sign TLS, point Node at your CA bundle before running `pnpm install` or any `prisma` command:

```powershell
$env:NODE_EXTRA_CA_CERTS = "C:\path\to\corporate-ca-bundle.pem"
```

```bash
export NODE_EXTRA_CA_CERTS=/path/to/corporate-ca-bundle.pem
```

## Configuration

All platform settings use the `NETPULSE_*` prefix (dashboard browser settings use `NEXT_PUBLIC_NETPULSE_*`). See `apps/api/.env.example` and `apps/dashboard/.env.example` for the full list. Legacy `TELEMETRY_*` names are still accepted for one release and mapped with a warning at startup.

## Roadmap

1. **Phase 1 — Platform foundation** (done): multi-tenant API and dashboard, `@netpulse/*` packages, `NETPULSE_*` configuration, hosted-cloud marketing and billing removed.
2. **Phase 2 — SNMP device monitoring** (done): `Device` and `DeviceSample` models, lease-based poller, device CRUD, `DEVICE_UNREACHABLE` / `DEVICE_LATENCY` alert conditions, devices dashboard, sample retention.
3. **Phase 3 — Live updates** (done): WebSocket endpoint on the API with ticket-based auth; dashboard devices page subscribes instead of polling.
4. **Phase 4 — Horizontal scale** (done): Redis Streams ingest with consumer-group writers, two API instances behind Nginx, k6 load test with 10k simulated devices. Results in [docs/SCALE.md](docs/SCALE.md).
5. **Phase 5 — AI assistant** (done): tool-calling chat over device, anomaly, alert and error telemetry (project-scoped tools, PII-scrubbed), 30-minute-bucket z-score anomaly scan with an `ANOMALY_DETECTED` alert condition, and generated Impact / Timeline / Likely cause / Next steps incident summaries. Provider is any OpenAI-compatible endpoint; verified with a local Ollama. Details in [docs/AI.md](docs/AI.md).

Details for every phase, including files to touch and verification steps, are in [docs/NETPULSE-PLAN.md](docs/NETPULSE-PLAN.md).

## Documentation

- [docs/AI.md](docs/AI.md) — assistant tools, anomaly detection, incident summaries, provider setup
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — request flow, data model, workers
- [docs/ALERT-RULES.md](docs/ALERT-RULES.md) and [docs/ALERT-WEBHOOKS.md](docs/ALERT-WEBHOOKS.md)
- [docs/CHECK-INS.md](docs/CHECK-INS.md), [docs/PII-SCRUBBING.md](docs/PII-SCRUBBING.md), [docs/RBAC.md](docs/RBAC.md)
- [DEPLOYMENT.md](DEPLOYMENT.md) — self-hosting with Docker

## Credits

NetPulse is built on [Telemetry Tracker](https://github.com/Telemetry-Tracker/telemetry-tracker) (MIT). The original LICENSE is preserved in this repository. Auth, org/project model, alert rules, webhook delivery, and dashboard shell originate from that project.

## License

MIT. See [LICENSE](LICENSE).
