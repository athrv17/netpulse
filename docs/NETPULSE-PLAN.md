# NetPulse — phased implementation plan

Repo: `C:\Workspace\netpulse` (fork of Telemetry Tracker, MIT). pnpm 9 monorepo: `apps/api` (Fastify 5 + Prisma 6, ESM, Vitest), `apps/dashboard` (Next.js 15 App Router, Tailwind 3, SWR, Recharts, Vitest), `packages/telemetry-*` (SDKs), `scripts/` (publish tooling), `selfhost/`.

All paths below are relative to the repo root. Windows commands are PowerShell.

---

## What to reuse (read these before writing new code)

| Existing piece | Where | Reuse for |
|---|---|---|
| **Session + project scoping + role gate** | `apps/api/src/routes/checkins.ts` → `scope()` helper: `requireSessionUser` → `resolveReadProjectIdWithSession` → `getMembershipRoleForProject` | Copy verbatim for device routes. Add `canManageDevices(role)` to `apps/api/src/lib/org-permissions.ts` (OWNER/EDITOR write, VIEWER read). |
| **API-key auth for machine ingest** (`tt_live_<publicId>_<secret>`) | `apps/api/src/middleware/ingest-auth.ts` (`createIngestAuthPreHandler`, `requireIngestProjectId`), `apps/api/src/lib/api-key-auth.ts` | Agent-push endpoint `POST /ingest/device-samples` (Phase 2) — this is also what k6 hits in Phase 4. |
| **AES-256-GCM secret-at-rest with key rotation** | `apps/api/src/lib/checkin-secrets.ts` (`encryptWith`/`decryptWith`, `v1.<kid>.<b64>` format, `CHECKIN_ENCRYPTION_KEY[_PREVIOUS]`), re-encrypt job `apps/api/src/jobs/checkin-reencrypt.ts` | SNMP community strings / v3 auth+priv passphrases. Do **not** add a second key; generalise the module (see Phase 2). Also reuse `redactCheckInSecrets` pattern for log redaction. |
| **Lease-based job claiming** (`FOR UPDATE SKIP LOCKED`, `lease_owner`, `lease_expires_at`, renew/complete/fail) | `apps/api/src/lib/brief-generation-job.ts`, worker loop `apps/api/src/lib/brief-worker.ts`, CLI `apps/api/src/jobs/run-alert-webhook-worker.ts` (`--once`, poll ms) | Poller scheduling: claim a batch of due devices so two poller instances never double-poll. Same shape for the anomaly job in Phase 5. |
| **Alert-rule conditions → fire → webhook queue** | `apps/api/src/lib/alert-rules.ts` (`AlertRuleCondition` union, zod `conditionSchema`, `evaluateCondition` switch, `SCHEDULED_CONDITION_TYPES`, `tryClaimAlertRuleFire` cooldown), `fireProjectAlert` in `alert-dispatch.ts`, `AlertWebhookDelivery` outbox + `alert-webhook-worker.ts` | Add `DEVICE_UNREACHABLE` and `DEVICE_LATENCY` conditions. Delivery is free — `fireProjectAlert` already enqueues webhook rows. |
| **Scheduled sweep + heartbeat** | `apps/api/src/jobs/alert-rules-evaluator.ts`, `ScheduledJobHeartbeat` model, `evaluatorIsStale` | Poller and anomaly job each write a heartbeat row so the dashboard can show "poller: ok / unavailable" like check-ins do. |
| **Retention cron** | `apps/api/src/jobs/retention.ts` (`retainProject`, per-plan `retentionDays`, `dryRun`, keyset batching) | Add `DeviceSample` pruning inside the same transaction — don't write a second cron. |
| **PII scrub** | `apps/api/src/lib/ingest-pii-scrub.ts`, `pii-scrub.ts` | Only relevant if you let agents push free-text (`sysDescr`, `sysContact`). Run `scrubPiiText` on those two fields. Not needed for numeric samples. |
| **Rate-limit scopes** | `apps/api/src/app.ts` (`ingestScope`, `apiScope`, `rateLimitMax*` in `lib/rate-limit-env.ts`) | Register device routes inside `apiScope`; agent push inside `ingestScope`. |
| **Dashboard server-action + client pattern** | `apps/dashboard/app/dashboard/checkins/{page.tsx,actions.ts,CheckInsClient.tsx}`, `lib/dashboard-api.ts` (`dashboardApiFetch` adds session + `X-Project-Id` + `X-Organization-Id`) | Devices page. |
| **Nav + icons** | `apps/dashboard/app/components/dashboard/shell/dashboard-nav.ts` (items array L49–63) | Add Devices entry. |
| **Integration test harness** | `apps/api/src/checkins.integration.test.ts` (`describe.skipIf(RUN_DB_INTEGRATION_TESTS !== "true")`, creates org/project/users/sessions, `createApp()` + `inject`) | Device route tests. |
| **Prisma raw upsert** | `routes/ingest.ts` `/session` uses `$executeRaw INSERT … ON CONFLICT` | Pattern for the batch sample insert if `createMany` isn't enough. |

---

## Phase 1 — Rebrand to NetPulse, drop unneeded SDKs

### 1.1 Decisions

- **Keep** `packages/telemetry-core` and `packages/telemetry-node` (rename scope to `@netpulse/core`, `@netpulse/node`). The dashboard imports `@telemetry-tracker/core`; `node` is the natural SDK for a future NetPulse agent.
- **Remove** `packages/telemetry-react-native`, `packages/telemetry-vite-plugin`, `packages/telemetry-next`, and `scripts/publish-packages.mjs`, `scripts/assert-sdk-publish-context.mjs`, `scripts/measure-sdk-sizes.mjs`, `scripts/lib/publish-guards.mjs`, `scripts/lib/publish-guards.test.mjs`.
- **Keep API-key prefixes** `tt_live_`, `tt_read_`, `ttc_` for now — they are in regexes, tests, docs, and the dashboard key UI; renaming is a separate, optional phase. Leave a TODO in `apps/api/src/lib/api-key-auth.ts`.
- **Env prefix**: `TELEMETRY_*` → `NETPULSE_*`, `NEXT_PUBLIC_TELEMETRY_*` → `NEXT_PUBLIC_NETPULSE_*`. Do it with a single sed-style pass plus a compat shim (below) so nothing silently breaks.
- **Keep** `LICENSE` byte-for-byte. Add credit to README.
- Don't rename Prisma models/tables or the DB name (`telemetry`) — zero functional value, high migration risk.

### 1.2 Files to touch

**Root**
- `package.json` — `"name": "netpulse"`; scripts: remove `publish:packages`, `publish:dry`, `test:publish-guards`, `sdk:sizes`; `test` → `pnpm --filter api test && pnpm --filter dashboard test && pnpm --filter @netpulse/core test && pnpm --filter @netpulse/node test`. Keep `pnpm.overrides` (they pin CVE fixes).
- `pnpm-workspace.yaml` — unchanged (globs). Run `pnpm install` after deleting package dirs to regenerate `pnpm-lock.yaml`.
- `README.md` — rewrite header/intro for NetPulse; add section:
  ```md
  ## Credits
  NetPulse is built on [Telemetry Tracker](https://github.com/Telemetry-Tracker/telemetry-tracker) (MIT).
  The original LICENSE is preserved in this repository. Auth, org/project model, alert rules,
  webhook delivery, and dashboard shell originate from that project.
  ```
- `README.de.md`, `README.es.md`, `README.fr.md` — delete (or leave untouched and link from README as "upstream translations"). Recommend delete.
- `TRADEMARK.md` — delete (it's Telemetry Tracker's mark). `CHANGELOG.md` — truncate to a single `## 0.1.0 — NetPulse fork` entry; note that `apps/api/scripts/generate-api-version.cjs` reads the top CHANGELOG heading to produce `src/generated/api-version.ts`, so keep a semver heading.
- `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md`, `DEPLOYMENT.md` — replace brand strings; delete Railway/Stripe-specific sections from DEPLOYMENT.md.
- `docker-compose.yml` — volume `telemetry_pgdata` → `netpulse_pgdata`; comment paths.
- `Dockerfile` L68–69 and `selfhost/dashboard.Dockerfile` L33–34 — remove `pnpm --filter @telemetry-tracker/next build`; rename `core`.
- `selfhost/docker-compose.yml`, `selfhost/.env.example` — env prefixes and image names.
- `eslint.config.mjs` — no package-specific rules; nothing except the `**/packages/**/*.test.ts` ignore stays.
- `.github/workflows/ci.yml` — last step: `git add -A packages/telemetry-core/dist apps/api/src/generated` (drop `telemetry-next/dist`). `.github/workflows/production-migrate.yml` L41 — `pnpm --filter @netpulse/core build && pnpm --filter @netpulse/node build`. Delete `github-release.yml` and `release-email.yml` (SDK publish + marketing mail). `.github/CODEOWNERS`, issue templates — brand text.
- `.cursor/*`, `packages/.cursor/BUGBOT.md`, `apps/*/.cursor` — delete or rebrand (editor rules, no runtime effect).

**`apps/api`**
- `package.json` — nothing structural. Optional `"name": "netpulse-api"` (then update every `pnpm --filter api` → `--filter netpulse-api` in root scripts, CI, Dockerfiles, DEPLOYMENT.md). Recommend leaving `api`.
- `.env.example` — rename all `TELEMETRY_*` keys (list below); drop Stripe/affiliate/R2/MCP blocks you won't use (keep code; just don't advertise).
- `src/app.ts` L100 — `{ service: "telemetry-api" }` → `"netpulse-api"`.
- `src/lib/email.ts`, `email-chrome.ts`, `email-brand-logo.ts`, `notification-email-template.ts`, `release-email-template.ts` — brand name, from-address default, logo.
- `src/lib/dashboard-origin.ts`, `cors-config.ts` — default `telemetry-tracker.com` origins → your domain or localhost.
- `src/lib/mcp-tools.ts`, `mcp-output.ts` — server name string.
- `src/middleware/ingest-auth.ts` L30 — error text mentions key format; keep (prefix unchanged).
- Env var renames (every file under `apps/api/src` and `apps/dashboard` that reads them — 108 files reference `TELEMETRY_`; do a repo-wide replace, then review the diff):
  `TELEMETRY_PROJECT_ID, TELEMETRY_ORGANIZATION_ID, TELEMETRY_API_VERSION, TELEMETRY_DASHBOARD_ORIGIN, TELEMETRY_ALLOW_REGISTRATION, TELEMETRY_ALLOW_UNAUTHENTICATED_READS, TELEMETRY_INGEST_PII_SCRUB[_MAX_DEPTH|_MAX_NODES], TELEMETRY_EMAIL_FROM, TELEMETRY_EMAIL_REPLY_TO, TELEMETRY_MCP_ENABLED, TELEMETRY_SESSION_COOKIE, TELEMETRY_PROJECT_COOKIE, TELEMETRY_ORG_COOKIE, TELEMETRY_AI_BRIEF_*, TELEMETRY_BRIEF_*, TELEMETRY_SDK_RELEASE_PUBLISH, TELEMETRY_DISABLED, TELEMETRY_API_KEY, TELEMETRY_APP, TELEMETRY_INGEST_URL, NEXT_PUBLIC_TELEMETRY_{API_KEY,APP,INGEST_URL,PUBLIC_DASHBOARD,RELEASE}`.
- **Compat shim** (new) `apps/api/src/lib/env-compat.ts`: at startup, for each `NETPULSE_X` not set but `TELEMETRY_X` set, copy it and `console.warn`. Import first in `src/index.ts` and in each `src/jobs/run-*.ts`. Same shim in `apps/dashboard/instrumentation.ts`. Remove after one release.

**`apps/dashboard`**
- `package.json` — deps: `@telemetry-tracker/core` → `@netpulse/core`; **remove** `@telemetry-tracker/next`.
- `app/components/analytics/ProductTelemetry.tsx` — imports `TelemetryProvider, useTrackPage` from the removed `next` package. Either delete it and its mount in `app/layout.tsx` + `lib/product-telemetry.ts` (+ test), or inline a 30-line version using `@netpulse/core` (`init`, `trackPage`). Recommend delete — you'll monitor NetPulse with NetPulse later.
- `next.config.ts` L40 comment; `outputFileTracingRoot` stays.
- `app/layout.tsx`, `app/components/marketing/**`, `app/components/legal/**`, `lib/site-url.ts`, `lib/hosted-cloud.ts`, `lib/marketing-json-ld.ts`, `lib/contact-email.ts`, `lib/auth-href.ts`, `lib/google-analytics.ts` (hard-coded GA id `G-VL5GTNNCHH` → remove default), `lib/sentry*.ts`, `lib/changelog.ts` — brand strings, domain, OG metadata, favicon/logo in `public/`.
- Marketing/SEO pages that are Telemetry-Tracker-specific — **delete** rather than rebrand: `app/error-tracking/**`, `app/sentry-alternative/`, `app/self-hosted-error-tracking/`, `app/monitoring/**`, `app/features/**`, `app/affiliates/**`, `app/pricing/`, `app/llms.txt/`, `app/docs/{nextjs,nuxt,vue,react-native,nestjs,node,sdk,sdk-privacy,source-maps,migrate-from-sentry,ingest-proxy,releases}` and their `components/marketing/*` counterparts. Keep `app/docs/{alerts,checkins,dashboard,self-hosting}` and rebrand. Keep `privacy`, `terms`, `cookies` but strip company specifics.
- `lib/sdk-setup-snippets.ts`, `lib/connect-app-setup.ts` (+ tests) — SDK install snippets reference `@telemetry-tracker/*`; reduce to `core` and `node` entries, rename scope.
- `app/dashboard/settings/{billing,affiliates,source-maps,agent-access}` — leave code, but hide from `dashboard-nav.ts`/settings nav if you don't want them in the portfolio UI.
- `app/components/dashboard/shell/dashboard-nav.ts` — label "Check-ins" stays; you'll add Devices in Phase 2.

**`packages/`**
- `rm -r packages/telemetry-react-native packages/telemetry-vite-plugin packages/telemetry-next`
- `packages/telemetry-core/package.json`, `packages/telemetry-node/package.json` — `"name": "@netpulse/core|node"`, `"repository"`, README. `telemetry-node` depends on `@telemetry-tracker/core: workspace:*` → `@netpulse/core`. Rebuild `dist/` (CI diffs committed dist).

### 1.3 Commands (Windows)

```powershell
cd C:\Workspace\netpulse
Remove-Item -Recurse -Force packages\telemetry-react-native, packages\telemetry-vite-plugin, packages\telemetry-next
Remove-Item scripts\publish-packages.mjs, scripts\assert-sdk-publish-context.mjs, scripts\measure-sdk-sizes.mjs, scripts\lib\publish-guards.mjs, scripts\lib\publish-guards.test.mjs
# scope rename (review the diff — excludes lockfile/dist/node_modules)
rg -l "@telemetry-tracker/" --glob '!node_modules' --glob '!pnpm-lock.yaml' --glob '!**/dist/**' | % { (Get-Content $_ -Raw) -replace '@telemetry-tracker/', '@netpulse/' | Set-Content $_ -NoNewline -Encoding utf8 }
rg -l "TELEMETRY_" apps scripts selfhost .github Dockerfile DEPLOYMENT.md docs --glob '!node_modules' --glob '!**/dist/**' | % { (Get-Content $_ -Raw) -replace '\bTELEMETRY_', 'NETPULSE_' | Set-Content $_ -NoNewline -Encoding utf8 }
pnpm install            # regenerates lockfile without removed packages
pnpm -r run build       # rebuild core/node dist (committed)
pnpm lint; pnpm test
```
Note: `Set-Content -Encoding utf8` on PowerShell 5.1 writes a BOM. Use `[IO.File]::WriteAllText($_, $text, [Text.UTF8Encoding]::new($false))` instead, or do the replace with `node -e` to avoid mojibake (this repo has `—`/`→` in strings).

### 1.4 Verify
- `pnpm lint` clean; `pnpm test` green (API unit tests don't need a DB; set `RUN_DB_INTEGRATION_TESTS=true` with Postgres up to run integration suites).
- `docker compose up -d postgres`; `copy apps\api\.env.example apps\api\.env`; `pnpm db:migrate`; `pnpm db:seed-api-key`; `pnpm dev:api` → `curl http://localhost:3001/` returns `{"service":"netpulse-api"}`.
- `copy apps\dashboard\.env.example apps\dashboard\.env`; `pnpm dev:dashboard` → register, create org/project, no "Telemetry Tracker" visible in UI (`rg -i "telemetry tracker" apps --glob '!node_modules'` returns only README credit).
- Tests to add: `apps/api/src/lib/env-compat.test.ts` (copies legacy var, warns once, doesn't override explicit new var).

---

## Phase 2 — SNMP device monitoring

### 2.1 Prisma

Append to `apps/api/prisma/schema.prisma`:

```prisma
enum DeviceType { SWITCH AP SERVER }
enum SnmpVersion { V1 V2C V3 }

model Device {
  id                 String       @id @default(uuid())
  project_id         String       @map("project_id")
  project            Project      @relation(fields: [project_id], references: [id], onDelete: Cascade)
  name               String
  host               String                       // IP or DNS name
  snmp_version       SnmpVersion  @default(V2C)   @map("snmp_version")
  snmp_port          Int          @default(161)   @map("snmp_port")
  /// AES-256-GCM via lib/secrets-at-rest.ts (same key as check-ins). v1/v2c community or v3 JSON {user,authKey,privKey,...}.
  snmp_secret_encrypted String                    @map("snmp_secret_encrypted")
  type               DeviceType
  enabled            Boolean      @default(true)
  poll_interval_seconds Int       @default(30)    @map("poll_interval_seconds")
  /// Poller scheduling (lease pattern, see brief-generation-job.ts)
  next_poll_at       DateTime?    @map("next_poll_at")
  lease_owner        String?      @map("lease_owner")
  lease_expires_at   DateTime?    @map("lease_expires_at")
  /// Denormalised last state for cheap table rendering
  last_sample_at     DateTime?    @map("last_sample_at")
  last_reachable     Boolean?     @map("last_reachable")
  last_latency_ms    Float?       @map("last_latency_ms")
  created_at         DateTime     @default(now()) @map("created_at")
  updated_at         DateTime     @updatedAt      @map("updated_at")
  deleted_at         DateTime?    @map("deleted_at")
  samples            DeviceSample[]

  @@unique([project_id, host, snmp_port])
  @@index([project_id, deleted_at])
  @@index([enabled, next_poll_at])          // poller claim query
}

model DeviceSample {
  id              BigInt   @id @default(autoincrement())
  device_id       String   @map("device_id")
  device          Device   @relation(fields: [device_id], references: [id], onDelete: Cascade)
  ts              DateTime @default(now())
  reachable       Boolean
  uptime_seconds  BigInt?  @map("uptime_seconds")   // sysUpTime is TimeTicks (1/100 s); store seconds
  if_oper_status  Json?    @map("if_oper_status")    // { "1": "up", "2": "down", ... } keyed by ifIndex
  latency_ms      Float?   @map("latency_ms")
  packet_loss_pct Float?   @map("packet_loss_pct")
  error           String?                           // snmp timeout / auth failure text, truncated to 200

  @@index([device_id, ts(sort: Desc)])
  @@index([ts])                                     // retention prune
}
```
Add `devices Device[]` to `model Project`. Use `BigInt` id for `DeviceSample` — at 10k devices × 2/min this table grows ~29M rows/day; UUIDs would double index size.

Migration:
```powershell
pnpm --filter api exec prisma migrate dev --name device_monitoring
```
Then edit the generated `apps/api/prisma/migrations/<ts>_device_monitoring/migration.sql` to add a partial index the poller needs (Prisma can't express it):
```sql
CREATE INDEX "Device_due_idx" ON "Device" ("next_poll_at") WHERE "enabled" = true AND "deleted_at" IS NULL;
```
(Keep the Prisma `@@index([enabled, next_poll_at])` too, or drop it and keep only the partial — one or the other.)

### 2.2 API — new/modified files

| File | Purpose |
|---|---|
| **modify** `src/lib/checkin-secrets.ts` → **rename** to `src/lib/secrets-at-rest.ts` | Export generic `encryptSecret(plaintext)`, `decryptSecret(ciphertext)`, `isEncryptedWithCurrentKey`, keep `createCheckInSecret`, `decryptCheckInSecret`, `redactCheckInSecrets` as thin wrappers so nothing else changes. Add `redactSnmpSecrets(text)` (strip `community=`/`authKey=` from error strings) and compose it into the logger serializer in `app.ts`. Update `jobs/checkin-reencrypt.ts` to also re-encrypt `Device.snmp_secret_encrypted`. |
| **new** `src/lib/devices.ts` | zod schemas: `deviceCreateSchema` (`name 1–120`, `host` validated as IPv4/IPv6 or RFC-1123 hostname, `type`, `snmpVersion`, `snmpPort 1–65535`, `community` (v1/v2c) or `v3: {user, authProtocol, authKey, privProtocol, privKey, level}`, `pollIntervalSeconds 15–3600`, `enabled`); `devicePublicView(row)` (never returns secret); `listDevices`, `createDevice` (encrypts secret, sets `next_poll_at = now`), `updateDevice`, `softDeleteDevice`; `MAX_DEVICES_PER_PROJECT` + plan limit via `src/config/plans.ts` (add `maxDevicesPerProject`). SSRF guard: reject `host` that resolves to loopback/link-local unless `NETPULSE_ALLOW_PRIVATE_TARGETS=true` (dev default true; mirrors `alert-webhook-dispatch.ts` DNS pin). |
| **new** `src/lib/device-samples.ts` | `DeviceSampleInput` type, `insertDeviceSamples(prisma, rows[])` (`createMany` + update `Device.last_*` in one `$transaction`), `queryDeviceSamples(prisma, deviceId, {from, to, limit, bucketSeconds?})` — raw SQL `date_bin()` downsample (`avg(latency_ms)`, `avg(packet_loss_pct)`, `bool_and(reachable)`) so a 24 h sparkline returns ≤ 300 points; `deviceUptimePercent(prisma, deviceId, windowMinutes)`. **This is the single write seam Phase 4 replaces.** |
| **new** `src/lib/snmp-probe.ts` | `net-snmp` wrapper: `probeSnmp(device, secret, {timeoutMs})` → `{ uptimeSeconds, ifOperStatus, error? }`. OIDs: `1.3.6.1.2.1.1.3.0` sysUpTime; `subtree 1.3.6.1.2.1.2.2.1.8` ifOperStatus (map 1→up,2→down,3→testing,…); cap walk at 512 interfaces. Create session per probe, `session.close()` in `finally`. v3 via `snmp.createV3Session`. |
| **new** `src/lib/latency-probe.ts` | `probeLatency(host, {count: 4, timeoutMs: 1000, tcpPort?})`. **Windows note:** raw ICMP needs admin and `net-ping`/`raw-socket` native builds are painful on Windows; default to a **TCP connect probe** (`net.connect` to `snmpPort` fails for UDP — use `tcpPort` default 22 for servers/switches, 80 for APs, configurable per device) and fall back to spawning the OS `ping` (`ping -n 4 -w 1000 host` on win32, `ping -c 4 -W 1 host` elsewhere) parsing avg/loss. Both return `{ latencyMs, packetLossPct }`. |
| **new** `src/lib/device-poller.ts` | `claimDueDevices(prisma, {workerId, now, batch: 50, leaseMs})` — `FOR UPDATE SKIP LOCKED` on `Device WHERE enabled AND deleted_at IS NULL AND next_poll_at <= now AND (lease_expires_at IS NULL OR < now) ORDER BY next_poll_at LIMIT batch`, set lease. `pollDevice(device)` → runs `probeSnmp` + `probeLatency` concurrently with `Promise.allSettled`, builds `DeviceSampleInput`. `releaseDevice(prisma, id, workerId, nextPollAt)` sets `next_poll_at = now + poll_interval_seconds`, clears lease. `runPollerTick(deps)` → claim → `p-limit`-style concurrency 25 → `insertDeviceSamples` once per tick → heartbeat `scheduledJobHeartbeat` upsert with `job: "device-poller"`. Inject `probeSnmp`/`probeLatency` via `deps` for tests. |
| **new** `src/jobs/run-device-poller.ts` | CLI loop like `run-alert-webhook-worker.ts`: `--once`, `NETPULSE_POLLER_TICK_MS` (default 1000), `NETPULSE_POLLER_BATCH` (50), `NETPULSE_POLLER_CONCURRENCY` (25), `NETPULSE_SNMP_TIMEOUT_MS` (2000), `NETPULSE_POLLER_LEASE_MS` (20000). Graceful `SIGINT`: stop claiming, await in-flight. |
| **new** `src/routes/devices.ts` | Registered in `apiScope`. Copy `scope()` from `routes/checkins.ts`. Routes: `GET /project/devices` (list + `poller: ok|unavailable` via heartbeat), `POST /project/devices` (OWNER/EDITOR, 201), `GET /project/devices/:id`, `PATCH /project/devices/:id`, `DELETE /project/devices/:id` (soft), `POST /project/devices/:id/poll-now` (sets `next_poll_at = now`), `GET /project/devices/:id/samples?from&to&bucket` (≤ 7 d window, default 24 h), `GET /project/devices/:id/interfaces` (latest `if_oper_status`). All `Cache-Control: no-store`. |
| **new** `src/routes/device-ingest.ts` | Registered in `ingestScope` with `createIngestAuthPreHandler`. `POST /ingest/device-samples` body `{ samples: [{deviceId, ts?, reachable, uptimeSeconds?, ifOperStatus?, latencyMs?, packetLossPct?}] } max 500`; verifies every `deviceId` belongs to `request.ingestProjectId`; calls `insertDeviceSamples`. Lets a remote agent (or k6) push samples for devices the central poller can't reach. Meter with `addIngestUnits(prisma, projectId, samples.length)`. |
| **modify** `src/app.ts` | `await f.register(deviceRoutes)` in `apiScope`; `await f.register(deviceIngestRoutes)` in `ingestScope`. |
| **modify** `src/lib/org-permissions.ts` | `export function canManageDevices(role)` = OWNER or EDITOR. |
| **modify** `src/lib/alert-rules.ts` | Add condition types:<br>`DeviceUnreachableCondition { type:"DEVICE_UNREACHABLE"; deviceIds: string[] \| null /* null = any device in project */; consecutiveSamples: number /* 1–20, default 2 */ }`<br>`DeviceLatencyCondition { type:"DEVICE_LATENCY"; deviceIds: string[] \| null; thresholdMs: number; windowMinutes: number; aggregate: "avg" \| "p95" }`<br>zod schemas + add both to `conditionSchema` union, `normalizeCondition`, `parseStoredConditions`, `SCHEDULED_CONDITION_TYPES`, `evaluateCondition` switch (new `evaluateDeviceUnreachableCondition`: last N samples per device all `reachable=false`; `evaluateDeviceLatencyCondition`: raw SQL `percentile_cont(0.95)`). `hrefHint: "devices"` → `hrefForHints` returns `/dashboard/devices?device=<id>`. Validate `deviceIds` belong to project in `createAlertRule`/`updateAlertRule`. Bump `MAX_CONDITIONS_PER_RULE` not needed. |
| **modify** `src/jobs/alert-rules-evaluator.ts` | Nothing — device conditions are `SCHEDULED_CONDITION_TYPES`, so the existing 5-min sweep picks them up. For faster reaction, add `NETPULSE_DEVICE_RULES_EVALUATE_ON_POLL=true` → `runPollerTick` calls `evaluateAlertRulesForProject(prisma, projectId, "scheduled")` for projects whose sample `reachable` flipped (cheap, cooldown-protected). |
| **modify** `src/jobs/retention.ts` | In `retainProject` transaction: `tx.deviceSample.deleteMany({ where: { ts: { lt: cutoff }, device: { project_id: projectId } } })`; add `deviceSamplesDeleted` to `RetentionSweepResult`; dry-run count. |
| **modify** `src/lib/health.ts` | Optional: include `poller` heartbeat age in `HEALTH_DETAILED` output. |
| **modify** `src/config/plans.ts` | `maxDevicesPerProject` per tier (FREE 25, PRO 250, BUSINESS 2500 — or just one number if you drop billing). |
| **modify** `package.json` (api) | deps: `net-snmp ^3`; scripts: `"device-poller": "tsx src/jobs/run-device-poller.ts"`. (No `ping`/`raw-socket` dep — see latency-probe.) |

### 2.3 Dashboard

| File | Purpose |
|---|---|
| **new** `app/dashboard/devices/page.tsx` | Server component, `force-dynamic`, calls `deviceAction("GET")`, renders `<DevicesClient initial=…/>`; error fallback like check-ins. |
| **new** `app/dashboard/devices/actions.ts` | `"use server"`; `deviceAction(method, id?, action?: ""|"samples"|"interfaces"|"poll-now", body?, query?)` via `dashboardApiFetch("/api/project/devices…")`, `parseDashboardApiResourceId`. |
| **new** `app/dashboard/devices/DevicesClient.tsx` | Table (name, type badge, host, status dot from `last_reachable`, latency, uptime %, last seen), row expand → `<DeviceSparkline>`; add/edit dialog (`DeviceForm.tsx`) with SNMP version switch (community vs v3 fields), secret field write-only; "Poll now", enable/disable, delete. SWR `refreshInterval: 30_000` (Phase 3 replaces with WS). Poller status banner from `poller` field. |
| **new** `app/dashboard/devices/DeviceSparkline.tsx` | Recharts `<LineChart>` latency + shaded unreachable bands; fetches `samples?bucket=300` for 24 h. |
| **new** `app/dashboard/devices/DeviceForm.tsx` | zod client schema mirrored from API (`lib/devices.ts` below). |
| **new** `lib/devices.ts` | Shared types `DevicePublic`, `DeviceSamplePoint`, zod form schema, `deviceTypeLabel`. |
| **modify** `app/components/dashboard/shell/dashboard-nav.ts` | Insert `{ href: "/dashboard/devices", label: "Devices", enabled: true, icon: "devices" }` after Overview; add `devices` icon mapping (lucide `Router` or `Network`) wherever `icon` is resolved (`DashboardSidebar.tsx`). |
| **modify** `lib/alert-rules.ts` + `app/dashboard/alerts/AlertRuleEditor.tsx` | Mirror `DEVICE_UNREACHABLE` / `DEVICE_LATENCY` types; editor gets a "Device" condition group with device multi-select (fetch `/api/project/devices`). |
| **modify** `app/dashboard/overview/**` (optional) | KPI tile "Devices up / total". |

### 2.4 Env (`apps/api/.env.example`)

```
# --- NetPulse device poller ---
# Reuses CHECKIN_ENCRYPTION_KEY for SNMP secrets (32 bytes hex). Required to create devices.
# NETPULSE_POLLER_TICK_MS=1000
# NETPULSE_POLLER_BATCH=50
# NETPULSE_POLLER_CONCURRENCY=25
# NETPULSE_POLLER_LEASE_MS=20000
# NETPULSE_SNMP_TIMEOUT_MS=2000
# NETPULSE_LATENCY_PROBE=tcp|ping   (default tcp; ping shells out to OS ping)
# NETPULSE_ALLOW_PRIVATE_TARGETS=true   (default true outside production)
# NETPULSE_DEVICE_RULES_EVALUATE_ON_POLL=true
```
Root `docker-compose.yml`: no change yet. Optionally add a dev SNMP target so you can demo without hardware:
```yaml
  snmpd:
    image: polinux/snmpd      # or tandrup/snmpsim for many fake devices
    ports: ["127.0.0.1:1161:161/udp"]
```
Then add a device with host `127.0.0.1`, port `1161`, community `public`.

### 2.5 Run & verify (Windows)

```powershell
docker compose up -d
pnpm db:migrate
pnpm dev:api                       # terminal 1
pnpm --filter api device-poller    # terminal 2 (add -- --once to single-tick)
pnpm dev:dashboard                 # terminal 3
```
- Dashboard → Devices → Add `127.0.0.1:1161 / public / switch`. Within 30 s row shows green, uptime, latency; expand shows sparkline.
- Add a bogus host `10.255.255.1` → red after 2 polls; create alert rule `DEVICE_UNREACHABLE consecutiveSamples=2` with a webhook destination (use `https://webhook.site/...`) → run `pnpm --filter api alert-rules-evaluator` then `pnpm --filter api alert-webhook-worker -- --once` → POST arrives.
- `curl -H "Authorization: Bearer tt_live_…" -H "Content-Type: application/json" -d '{"samples":[{"deviceId":"<id>","reachable":true,"latencyMs":3}]}' http://localhost:3001/ingest/device-samples` → 204.
- Prisma Studio (`pnpm db:studio`) → `DeviceSample.snmp_secret_encrypted` is `v1.<kid>.…`, never plaintext.

### 2.6 Tests to add

- `src/lib/devices.test.ts` — schema rejects bad host/port, v3 requires auth fields when level ≠ noAuthNoPriv, public view omits secret.
- `src/lib/latency-probe.test.ts` — parses `ping` output for win32 and linux fixtures; TCP probe against an ephemeral `net.createServer`.
- `src/lib/snmp-probe.test.ts` — unit test the varbind → `{uptimeSeconds, ifOperStatus}` mapper with fixture varbinds (don't hit the network).
- `src/lib/device-poller.test.ts` — with injected fake probes: claim respects lease, `Promise.allSettled` keeps one failing device from blocking the batch, `next_poll_at` advanced, heartbeat written.
- `src/devices.integration.test.ts` (DB-gated) — OWNER creates, VIEWER gets 403 on POST/PATCH/DELETE, cross-project id → 404, samples endpoint buckets, soft-delete hides.
- `src/lib/alert-rules.test.ts` — extend: `DEVICE_UNREACHABLE` fires only after N consecutive, `DEVICE_LATENCY` p95 vs avg.
- `src/jobs/retention.test.ts` — extend: old `DeviceSample` rows pruned, recent kept, dry-run counts.
- Dashboard: `app/dashboard/devices/DevicesClient.test.tsx` (renders table, status dots), `actions.test.ts` (path building like `checkins/actions.test.ts`).

**You can stop after Phase 2** with a coherent product: CRUD, poller, alerts, retention, tests.

---

## Phase 3 — Live updates over WebSocket

### 3.1 Files
| File | Purpose |
|---|---|
| **new** `src/lib/sample-events.ts` | `SampleEventBus` interface `{ publish(projectId, event), subscribe(projectId, handler): () => void }` + `InMemorySampleEventBus` (Node `EventEmitter`). Phase 4 swaps in Redis. `insertDeviceSamples` publishes `{ type: "device.sample", deviceId, ts, reachable, latencyMs, packetLossPct }` after commit. |
| **new** `src/routes/ws.ts` | `@fastify/websocket` plugin. `GET /ws/devices` — auth on upgrade: read session bearer from `Sec-WebSocket-Protocol` subprotocol (`netpulse-session.<sessionId>`) or `?session=` → `requireSessionUser`-equivalent (`getSessionUser`), resolve project via `X-Project-Id`-equivalent query `?projectId=`, check membership (reuse `tryResolveReadProjectId` logic by building a fake request or extract its inner functions into `lib/read-project-request.ts` exports). Subscribe to bus for that project; forward JSON frames; ping every 25 s; close on session expiry. Per-connection cap `NETPULSE_WS_MAX_CONNECTIONS_PER_USER=5`. |
| **modify** `src/app.ts` | `await app.register(websocket, { options: { maxPayload: 16 * 1024 } })` before route scopes; register `wsRoutes` in its own scope with `clientIpKeyGenerator` rate limit on upgrade. |
| **modify** `src/lib/security-headers.ts` / `cors-config.ts` | Allow `Upgrade`; CORS origin check on handshake. |
| **modify** `src/lib/device-poller.ts` / `device-samples.ts` | Publish after insert. |
| Dashboard **new** `lib/use-device-stream.ts` | `useDeviceStream(projectId)` hook: `new WebSocket(wsUrl, ["netpulse-session." + sessionToken])`, reconnect with backoff, returns latest sample per device; `DevicesClient` merges into SWR cache (`mutate`) and drops `refreshInterval`. Session token is HttpOnly — expose a short-lived WS ticket instead: **new** API route `POST /api/ws-ticket` (session auth) returns a 60 s random ticket stored in memory/Redis; WS handshake presents the ticket. This avoids exposing the session cookie to JS. |
| Dashboard **new** `app/api/ws-ticket/route.ts` (Next route handler) | Proxies to API `POST /api/ws-ticket` with cookies so the client never sees the session id. |

### 3.2 Env
API: `NETPULSE_WS_ENABLED=true`, `NETPULSE_WS_MAX_CONNECTIONS_PER_USER=5`, `NETPULSE_WS_TICKET_TTL_MS=60000`. Dashboard: `NEXT_PUBLIC_NETPULSE_WS_URL=ws://localhost:3001` (falls back to deriving from `API_URL`).

### 3.3 Verify
`pnpm --filter api add @fastify/websocket`. Run API + poller; in dashboard open Devices in two tabs; `poll-now` a device → both tabs update without a fetch (Network tab shows a single `101` WS). `wscat -c "ws://localhost:3001/ws/devices?projectId=…&ticket=…"` prints frames.

### 3.4 Tests
`src/routes/ws.test.ts` — use `app.listen({port:0})` + `ws` client: bad ticket → close 4401; valid → receives frame when `bus.publish` called; project isolation (two projects, one socket each). `lib/sample-events.test.ts` — unsubscribe stops delivery. Dashboard `lib/use-device-stream.test.ts` with a mock WebSocket.

---

## Phase 4 — Redis Streams ingest + multi-instance fan-out + k6

### 4.1 Architecture
```
poller / POST /ingest/device-samples ──XADD──▶ netpulse:samples (Redis Stream)
                                                     │  consumer group "writers"
                                 run-sample-writer ◀─┘  XREADGROUP COUNT 500 BLOCK 1000 → createMany → XACK
                                                     └─ PUBLISH netpulse:events:<projectId>
api-1 ─┐ SUBSCRIBE netpulse:events:*  ──▶ local WS clients
api-2 ─┘
nginx :8080 → least_conn api-1 / api-2 (WS upgrade headers)
```

### 4.2 Files
| File | Purpose |
|---|---|
| **new** `src/lib/redis.ts` | `ioredis` singleton from `REDIS_URL`; separate `createSubscriberClient()` (pub/sub connections can't run commands). `isRedisConfigured()`. |
| **modify** `src/lib/device-samples.ts` | `insertDeviceSamples` becomes a `SampleSink` chosen at startup: `PostgresSampleSink` (Phase 2 code) or `RedisStreamSampleSink` (`XADD netpulse:samples MAXLEN ~ 1000000 * payload=<json>`). Serialize `BigInt` as string. `NETPULSE_SAMPLE_SINK=postgres|redis`. |
| **new** `src/lib/sample-writer.ts` | Consumer-group worker: `XGROUP CREATE netpulse:samples writers $ MKSTREAM` (ignore BUSYGROUP); loop `XREADGROUP GROUP writers <consumer> COUNT 500 BLOCK 1000 STREAMS netpulse:samples >`; parse → validate device ids exist (cache 60 s) → **one** `createMany({ skipDuplicates })` + one `UPDATE "Device" SET last_* FROM (VALUES …)` → `XACK`; publish per project `PUBLISH netpulse:events:<projectId> <json batch>`. On startup also `XAUTOCLAIM` pending > 60 s (crash recovery). Metrics log line per batch `{batch, ms, lagMs}`. |
| **new** `src/jobs/run-sample-writer.ts` | CLI (`--once`), env `NETPULSE_WRITER_BATCH=500`, `NETPULSE_WRITER_BLOCK_MS=1000`, `NETPULSE_WRITER_CONSUMER=<hostname-pid>`. |
| **new** `src/lib/sample-events-redis.ts` | `RedisSampleEventBus implements SampleEventBus` using `PSUBSCRIBE netpulse:events:*`; `publish` is a no-op for the API (the writer publishes). `app.ts` picks Redis bus when `REDIS_URL` set. |
| **modify** `src/routes/ws.ts` | Ticket store moves to Redis (`SET netpulse:wsticket:<t> <userId:projectId> EX 60`) so a ticket issued by api-1 works on api-2. |
| **modify** `src/lib/health.ts` | `redis: ok|down` + stream length `XLEN` + pending `XPENDING` summary when `HEALTH_DETAILED`. |
| **new** `deploy/nginx.conf` | `upstream api { least_conn; server api-1:3001; server api-2:3001; }`, `location /ws/ { proxy_http_version 1.1; proxy_set_header Upgrade $http_upgrade; proxy_set_header Connection "upgrade"; proxy_read_timeout 3600s; }`, `location / { proxy_pass http://api; }`, pass `X-Real-IP`. |
| **modify** `docker-compose.yml` | Add `redis: image: redis:7-alpine, command: ["redis-server","--appendonly","yes"], ports 127.0.0.1:6379`, healthcheck `redis-cli ping`. Add profile `scale`: `api-1`, `api-2` (build from `apps/api/Dockerfile`, env `REDIS_URL=redis://redis:6379`, `NETPULSE_SAMPLE_SINK=redis`), `sample-writer` (same image, `command: node dist/jobs/run-sample-writer.js`), `device-poller`, `nginx: image nginx:1.27-alpine, ports 8080:80, volume ./deploy/nginx.conf`. |
| **new** `load/k6-devices.js` | See 4.4. |
| **modify** `package.json` (api) | deps `ioredis ^5`; scripts `"sample-writer": "tsx src/jobs/run-sample-writer.ts"`. Root: `"load:k6": "k6 run load/k6-devices.js"`. |

### 4.3 Env
```
REDIS_URL=redis://localhost:6379
NETPULSE_SAMPLE_SINK=redis            # postgres (default) | redis
NETPULSE_SAMPLE_STREAM=netpulse:samples
NETPULSE_SAMPLE_STREAM_MAXLEN=1000000
NETPULSE_WRITER_BATCH=500
NETPULSE_WRITER_BLOCK_MS=1000
```

### 4.4 k6 script (`load/k6-devices.js`)
```js
import http from "k6/http";
import { check } from "k6";
import { Trend, Counter } from "k6/metrics";
const API = __ENV.API_URL || "http://localhost:8080";
const KEY = __ENV.API_KEY;                      // tt_live_…
const DEVICES = JSON.parse(open("./devices.json")); // 10,000 ids seeded by scripts/seed-load-devices.ts
const BATCH = 100;                              // 100 devices per POST → 100 requests per 30 s cycle
const ingestLag = new Trend("ingest_lag_ms", true);
export const options = {
  scenarios: {
    report: {
      executor: "constant-arrival-rate",
      rate: Math.ceil(DEVICES.length / BATCH / 30), // ≈ 4 req/s = 10k samples / 30 s
      timeUnit: "1s", duration: __ENV.DURATION || "5m",
      preAllocatedVUs: 20, maxVUs: 200,
    },
  },
  thresholds: { http_req_failed: ["rate<0.01"], http_req_duration: ["p(95)<300"] },
};
export default function () {
  const start = (__ITER * BATCH) % DEVICES.length;
  const samples = DEVICES.slice(start, start + BATCH).map((deviceId) => ({
    deviceId, reachable: Math.random() > 0.02, latencyMs: 2 + Math.random() * 40,
    packetLossPct: Math.random() < 0.05 ? 25 : 0, uptimeSeconds: 86400 + __ITER,
  }));
  const res = http.post(`${API}/ingest/device-samples`, JSON.stringify({ samples }),
    { headers: { "Content-Type": "application/json", Authorization: `Bearer ${KEY}` } });
  check(res, { "204": (r) => r.status === 204 });
}
```
Plus **new** `apps/api/scripts/seed-load-devices.ts` — creates 10,000 disabled devices (`enabled=false` so the poller ignores them) in one project and writes `load/devices.json`.

**How to read results**
- k6 summary: `http_req_duration p(95)` is API accept latency (should be < 50 ms with Redis sink because it's just `XADD`; with `NETPULSE_SAMPLE_SINK=postgres` compare — that's your "before/after" number). `http_req_failed` must be ≈ 0; 429s mean `RATE_LIMIT_INGEST_MAX` is too low for the test (raise it).
- Writer log lines: `batch` size should hover near 500 under load; `lagMs` = now − oldest message in batch; if it grows monotonically the writer can't keep up → run a second `sample-writer` (consumer group scales horizontally) or raise batch.
- `redis-cli XLEN netpulse:samples` stays bounded; `XPENDING netpulse:samples writers` should be ~0 after the run. `XINFO GROUPS netpulse:samples` shows `lag`.
- Postgres: `SELECT count(*) FROM "DeviceSample" WHERE ts > now() - interval '5 minutes'` ≈ 10,000 × 10 cycles = 100k rows for a 5-min run.
- Nginx: `docker compose logs nginx | grep -c " 204 "` split by upstream confirms both instances took traffic. Open the dashboard through `:8080` in two tabs while k6 runs → both get live frames (fan-out via pub/sub).

### 4.5 Tests
`src/lib/sample-writer.test.ts` — uses `ioredis-mock` or a real Redis in CI (add `redis` service to `.github/workflows/ci.yml`, gate with `RUN_REDIS_INTEGRATION_TESTS`): consumes, ACKs, idempotent on redelivery (`skipDuplicates` keyed how? add `@@unique([device_id, ts])` to `DeviceSample` so re-processing after a crash is safe), publishes per project. `src/lib/device-samples.test.ts` — sink selection by env. `src/lib/sample-events-redis.test.ts` — two buses on one Redis see each other's events.

---

## Phase 5 — AI assistant + anomaly detection

### 5.1 Files
| File | Purpose |
|---|---|
| **new** `src/lib/ai-provider.ts` | Vercel AI SDK `createOpenAI({ baseURL: NETPULSE_AI_BASE_URL, apiKey: NETPULSE_AI_API_KEY })` → works with OpenAI, Ollama (`http://localhost:11434/v1`), Groq, etc. Model from `NETPULSE_AI_MODEL`. `isAiConfigured()`. |
| **new** `src/lib/ai-tools.ts` | `tool()` definitions, **every one takes `projectId` from the authenticated route, never from the model**: `listDevices`, `getDeviceSamples(deviceId, windowMinutes, bucket)`, `getDeviceUptime`, `listRecentAlerts(windowMinutes)` (from `AlertEvent`), `getErrorSummary(windowMinutes)` (reuse `lib/errors-page-summary.ts`), `listAnomalies(windowMinutes)`. Clamp windows ≤ 7 d, rows ≤ 200. Output passes through `scrubPiiText` (reuse). |
| **new** `src/routes/ai-chat.ts` | `POST /api/ai/chat` in `apiScope`, session + project scope (same `scope()`), body `{ messages }` (max 30, each ≤ 4 kB); `streamText({ model, system, tools, maxSteps: 6 })` → `result.toDataStreamResponse()` piped to Fastify reply (`reply.hijack()`; set headers). Rate limit `RATE_LIMIT_AI_MAX=30`/min. Audit: `OrganizationAuditEvent` row per chat (reuse `lib/audit-log.ts`). |
| **new** `src/lib/anomaly-detection.ts` | Pure: `zScore(values, current)`, `detectAnomalies(series, {window: 48 /* 24 h of 30-min buckets */, threshold: 3, minSamples: 12})`. Runs over per-device `latency_ms` 30-min buckets and per-project error-rate buckets (reuse `countErrorOccurrences`/`countSessions` from `alert-rules.ts` — export them). |
| **new Prisma** `model Anomaly { id, project_id, device_id?, kind AnomalyKind(LATENCY|ERROR_RATE|PACKET_LOSS), ts, value Float, mean Float, stddev Float, z Float, summary String?, created_at }` + `@@unique([project_id, device_id, kind, ts])` + `@@index([project_id, ts(sort: Desc)])`. Migration `anomalies`. |
| **new** `src/jobs/anomaly-scan.ts` + `src/jobs/run-anomaly-scan.ts` | Every 5 min (hook into `runAlertRulesEvaluatorSweep` after `runCheckInSweep`, or separate CLI). For each project with devices: compute, upsert `Anomaly` rows (unique key makes re-runs idempotent), heartbeat `job: "anomaly-scan"`. New alert condition `ANOMALY_DETECTED { kinds[], minZ }` so anomalies can page through the existing webhook path. |
| **new** `src/lib/incident-summary.ts` | `generateIncidentSummary(prisma, model, {projectId, windowMinutes})`: gathers anomalies + alert events + unreachable devices, `generateText` with a fixed system prompt ("You are an NOC assistant… output: Impact / Timeline / Likely cause / Next steps, ≤ 200 words, cite device names"), stores result on `Anomaly.summary` or a `IncidentSummary` row; `POST /api/ai/incident-summary` returns it (cache 10 min via existing `brief-cache.ts` pattern). |
| Dashboard **new** `app/dashboard/assistant/page.tsx`, `AssistantPanel.tsx` | `useChat` from `ai/react` pointed at a Next route handler `app/api/ai/chat/route.ts` that proxies to the API with cookies (keeps API key server-side). Tool-call cards render device sparklines inline. Also a slide-over "Ask NetPulse" button in `DashboardTopNavActions.tsx`. |
| Dashboard **new** `app/dashboard/devices/AnomalyBadge.tsx`, `app/dashboard/anomalies/page.tsx` | List with z-score, "Summarise incident" button. |
| **modify** `dashboard-nav.ts` | Assistant, Anomalies entries. |
| `package.json` (api) | `ai`, `@ai-sdk/openai`, `zod` (present). Dashboard: `ai`, `@ai-sdk/react`. Scripts: `"anomaly-scan": "tsx src/jobs/run-anomaly-scan.ts"`. |

### 5.2 Env
```
NETPULSE_AI_BASE_URL=https://api.openai.com/v1   # or http://localhost:11434/v1 for Ollama
NETPULSE_AI_API_KEY=
NETPULSE_AI_MODEL=gpt-4o-mini
NETPULSE_AI_MAX_STEPS=6
RATE_LIMIT_AI_MAX=30
NETPULSE_ANOMALY_Z_THRESHOLD=3
NETPULSE_ANOMALY_WINDOW_BUCKETS=48
```
docker-compose (optional, profile `ai`): `ollama: image ollama/ollama, ports 11434, volume ollama_models` + a one-shot `ollama pull llama3.1:8b`.

### 5.3 Verify
Seed latency spikes: `UPDATE "DeviceSample" SET latency_ms = 400 WHERE device_id='…' AND ts > now()-interval '20 min'`; `pnpm --filter api anomaly-scan -- --once` → `Anomaly` rows; dashboard badge; "Summarise incident" produces text naming the device. Chat: "which devices went down in the last hour?" → tool call `listDevices`/`getDeviceSamples` visible in the panel.

### 5.4 Tests
`lib/anomaly-detection.test.ts` (pure math: flat series → none; single spike → z>3; too few samples → none). `lib/ai-tools.test.ts` — tools reject `deviceId` outside project, clamp windows. `routes/ai-chat.test.ts` — 401 without session, 503 when AI not configured, streams with a mocked provider (`ai` exports `MockLanguageModelV1`). `lib/incident-summary.test.ts` — prompt assembly contains device names and no secrets.

---

## Cross-cutting notes

- **Secrets in logs**: `app.ts` logger serializers already run `redactCheckInSecrets`; extend with the SNMP redactor in Phase 2 so a failed probe never logs a community string.
- **Soft-delete everywhere**: every device query must include `deleted_at: null` (mirror `CheckInMonitor`).
- **Project scoping in raw SQL**: always join through `Device.project_id`; never trust a `deviceId` from the client without the project filter (the integration test for cross-project 404 is the guard).
- **Windows dev**: `tsx watch` works; `net-snmp` is pure JS (no native build). Avoid `raw-socket`. Run k6 via `winget install k6` or Docker `grafana/k6`.
- **CI**: add `redis:7` service in Phase 4; keep `RUN_DB_INTEGRATION_TESTS=true`.
- **Commit cadence**: one PR per phase; Phase 1 as two commits (deletions, then renames) so the rename diff is reviewable.
