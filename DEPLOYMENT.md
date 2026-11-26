# Deployment guide

NetPulse has three runtime pieces:

1. **PostgreSQL** — database (required by the API)
2. **API** (`apps/api`) — Fastify ingest + read API (port 3001 locally)
3. **Dashboard** (`apps/dashboard`) — Next.js UI (port 3000 locally)

The dashboard calls the API via **`API_URL`** (server-side only). The API uses **`DATABASE_URL`** for Postgres.

**Repo layout:** the root `Dockerfile` builds the **production dashboard** image, and `apps/api/Dockerfile` builds the **API** image (also used by the worker services). Both use the repo root as build context. The root `docker-compose.yml` starts **Postgres only**, for local development. `selfhost/` contains the **one-command self-host stack** (Postgres + API + dashboard).

Later phases add Redis and an Nginx load balancer to the compose stack; see [docs/NETPULSE-PLAN.md](docs/NETPULSE-PLAN.md).

---

## Self-host with Docker Compose

Needs Docker with Compose v2.20+ and about 5 GB of free disk for the build. No Node or pnpm is needed on the host.

```bash
git clone https://github.com/athrv17/netpulse.git
cd netpulse/selfhost
cp .env.example .env
# Fill in POSTGRES_PASSWORD, CHECKIN_ENCRYPTION_KEY and DASHBOARD_API_SECRET, e.g. each with:
openssl rand -hex 32
docker compose up -d
```

Then open `http://localhost:3000`, register (the first account can always sign up), and create an organization, a project and an API key. Agents send telemetry to `http://localhost:3001` (`API_PUBLIC_URL`).

What the stack does:

- **Services:** `postgres` (16-alpine), `api` (`apps/api/Dockerfile`) and `dashboard` (`selfhost/dashboard.Dockerfile`, a Next.js standalone build). The API and dashboard run as the unprivileged `node` user.
- **Migrations:** the API runs `prisma migrate deploy` on every start, before it listens. Startup is ordered with healthchecks: Postgres, then the API, then the dashboard.
- **Secrets:** none ship with the stack. `docker compose up` refuses to start until the three secrets are set in `selfhost/.env`. Keep `CHECKIN_ENCRYPTION_KEY` with your database backups.
- **Network:** Postgres has no published port. The API and dashboard are published on `127.0.0.1` only. Put a TLS reverse proxy in front of them, or set `BIND_ADDRESS=0.0.0.0` to listen on all interfaces over plain HTTP.
- **Public URL:** `DASHBOARD_URL` is baked into the dashboard image at build time. After changing it, run `docker compose up -d --build`.
- **Signup:** after the first account, signup is invite-only unless `NETPULSE_ALLOW_REGISTRATION=true`.
- **Scheduled jobs (optional):** scheduled alert rules and check-ins need the evaluator, started with `docker compose --profile jobs up -d`. For retention, run `docker compose exec api node dist/jobs/run-retention.js` nightly from the host's cron.
- **Upgrading:** `git pull && docker compose up -d --build`. Migrations apply on start.

---

## Check-in monitoring requirement

Check-in monitors store a per-monitor secret encrypted with `CHECKIN_ENCRYPTION_KEY` (32 random bytes as hex). Set it before creating monitors and keep it with your backups. Device SNMP secrets (Phase 2) reuse the same key.

---

## Environment variables (core)

Copy `apps/api/.env.example` and `apps/dashboard/.env.example` for local dev. Legacy `TELEMETRY_*` names are mapped to `NETPULSE_*` for one release with a startup warning.

### API — required in production

| Variable | Description |
|----------|-------------|
| `DATABASE_URL` | PostgreSQL connection string |
| `NODE_ENV` | Set `production` for production CORS and auth behavior |
| `HOST` | `0.0.0.0` in containers (default) |
| `CORS_ORIGINS` or `DASHBOARD_ORIGIN` | Dashboard origin(s) when `NODE_ENV=production` |
| `NETPULSE_DASHBOARD_ORIGIN` | Base URL for invite links (no trailing slash) |
| `CHECKIN_ENCRYPTION_KEY` | 32 random bytes as hex; encrypts check-in and device secrets |

### API — recommended

| Variable | Description |
|----------|-------------|
| `HEALTH_CHECK_DATABASE` | `true` — `GET /health` checks Postgres and reports `database_latency_ms` |
| `HEALTH_DETAILED` | `true` — add `uptime_seconds` and `node_version` to `/health` (no secrets) |
| `NETPULSE_API_VERSION` | Optional override for `/health` `version`; normally set automatically at build from `CHANGELOG.md` |
| `NETPULSE_ALLOW_REGISTRATION` | `true` for open signups; omit or `false` for invite-only after bootstrap — see [docs/REGISTRATION-POLICY.md](docs/REGISTRATION-POLICY.md) |
| `SENTRY_DSN` | Optional uncaught-error reporting |
| `NETPULSE_INGEST_PII_SCRUB` | Ingest PII scrubbing — **enabled when unset**. Set `false` to store payloads as sent. See [docs/PII-SCRUBBING.md](docs/PII-SCRUBBING.md) |
| `RESEND_API_KEY`, `NETPULSE_EMAIL_FROM` | Optional transactional email (invites, password reset, notifications) |

### API — never in production

| Variable | Why |
|----------|-----|
| `INGEST_ALLOW_UNAUTHENTICATED` | Ingest must use API keys |
| `NETPULSE_ALLOW_UNAUTHENTICATED_READS` | Dashboard reads require login |

Rate limits (`RATE_LIMIT_*`) and ingest dev flags are documented in [docs/ENTITLEMENTS.md](docs/ENTITLEMENTS.md).

### Dashboard

| Variable | Description |
|----------|-------------|
| `API_URL` | API base URL reachable from the dashboard server (no trailing `/`). Default locally: `http://localhost:3001` |
| `NEXT_PUBLIC_SITE_URL` | Public dashboard URL for SEO/metadata (recommended in production) |
| `SENTRY_DSN` / `NEXT_PUBLIC_SENTRY_DSN` | Optional error reporting |
| `NEXT_PUBLIC_GA_MEASUREMENT_ID` | Optional GA4 id; nothing is loaded when unset |

Do not set `NEXT_PUBLIC_NETPULSE_PUBLIC_DASHBOARD=true` on a public production URL.

**`NEXT_PUBLIC_*` are build-time.** Next.js inlines them during `next build`. The root `Dockerfile` declares every `NEXT_PUBLIC_*` the dashboard reads as a build `ARG`; with plain Docker use `--build-arg NAME=value`. Changing any of them requires a rebuild of the dashboard image. Never put secrets in a `NEXT_PUBLIC_*` variable.

---

## Build and run

```bash
pnpm install
pnpm build                                   # packages, API (tsc), dashboard (next build)
pnpm --filter api exec prisma migrate deploy # with DATABASE_URL set
pnpm --filter api start                      # node dist/index.js
pnpm --filter dashboard start                # next start
```

Run the API and dashboard under a process manager (systemd, pm2) or as containers, and terminate TLS at a reverse proxy (Nginx/Caddy).

**Retention:** schedule `node dist/jobs/run-retention.js` (from `apps/api`) nightly so old telemetry is pruned.

**Alert rules evaluator:** for scheduled conditions (`HEARTBEAT`, `NO_EVENTS`, `SESSION_DROP`, `QUOTA_PERCENT`, scheduled `ERROR_RATE`, and the device conditions added in Phase 2), run `node dist/jobs/run-alert-rules-evaluator.js` every 5 minutes, and keep `node dist/jobs/run-alert-webhook-worker.js` running to drain deliveries. See [docs/ALERT-RULES.md](docs/ALERT-RULES.md) and [docs/ALERT-WEBHOOKS.md](docs/ALERT-WEBHOOKS.md).

---

## Before going live

Use [docs/PRODUCTION-READINESS.md](docs/PRODUCTION-READINESS.md) for the security and operations checklist. At minimum confirm: HTTPS at the proxy, `GET /health` with the database probe, ingest returns 401 without an API key, dashboard reads return 401 without a session, and CORS allows only the dashboard origin.

### Client IP resolution and rate limits

All API rate-limit scopes share one client-IP resolver. Behind a trusted reverse proxy that overwrites `X-Real-IP` at its edge, set `TRUST_RAILWAY_EDGE=true` (the name is historical). Otherwise leave it `false` so the socket peer is used. `X-Forwarded-For` never determines identity. For temporary diagnosis, `IP_DIAGNOSTIC_LOG=true` emits one info record per request with the raw headers and the resolved IP; disable it afterwards.

---

## Related docs

| Doc | Contents |
|-----|----------|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | System overview for contributors |
| [docs/ALERT-RULES.md](docs/ALERT-RULES.md) | Alert rule conditions, built-ins, evaluator |
| [docs/ALERT-WEBHOOKS.md](docs/ALERT-WEBHOOKS.md) | Webhook delivery queue and worker |
| [docs/ENTITLEMENTS.md](docs/ENTITLEMENTS.md) | Plans, ingest auth, rate limits |
| [docs/PRODUCTION-READINESS.md](docs/PRODUCTION-READINESS.md) | Go-live checklist |
| [docs/NETPULSE-PLAN.md](docs/NETPULSE-PLAN.md) | Phased implementation plan |
