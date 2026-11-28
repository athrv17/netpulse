# Changelog

All notable changes to the NetPulse platform (API + dashboard) are documented here.
Format based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added
- AI assistant + anomaly detection (Phase 5): `POST /api/ai/chat` streams tool-calling answers (listDevices, getDeviceSamples, getDeviceUptime, listRecentAlerts, getErrorSummary, listAnomalies; all bound to the caller's project, PII-scrubbed, windows <= 7 d) through any OpenAI-compatible endpoint (`NETPULSE_AI_BASE_URL` / `NETPULSE_AI_MODEL`, local Ollama supported); `anomaly-scan` job writes `Anomaly` rows for 30-minute buckets that deviate >= 3 sigma from the trailing 24 h with operational floors; `ANOMALY_DETECTED` alert condition; `POST /api/ai/incident-summary` with 10-minute cache; `GET /api/project/anomalies`; dashboard Assistant and Anomalies pages, anomaly badges on devices, "Ask NetPulse" top-bar button; `ai.chat` / `ai.incident_summary` audit actions; `ai` docker-compose profile. See docs/AI.md.
- Horizontal scale (Phase 4): `NETPULSE_SAMPLE_SINK=redis` appends accepted samples to a Redis Stream; `sample-writer` consumer-group worker drains it into Postgres in batches with XPENDING/XCLAIM crash recovery; Redis-backed WebSocket ticket store so tickets work across API instances behind a load balancer; `deploy/nginx.conf` and a `scale` docker-compose profile (two API instances, writer, poller, Nginx); `seed:load-devices` and `load/k6-devices.js` for a 10,000-device load test. Measurements in docs/SCALE.md.
- Live device updates (Phase 3): `SampleEventBus` publishing after each sample write, single-use WebSocket tickets (`POST /api/ws-ticket`), `GET /ws/devices` stream with per-user connection cap and session-expiry close, dashboard `useDeviceStream` hook with backoff reconnect; the Devices page polls only while the feed is offline.
- Device monitoring (Phase 2): `Device` and `DeviceSample` models, SNMP + latency poller with lease-based claiming (`pnpm --filter api device-poller`), device CRUD and sample/interface routes, agent push endpoint `POST /ingest/device-samples`, `DEVICE_UNREACHABLE` and `DEVICE_LATENCY` alert conditions, device sample retention, Devices dashboard page with latency chart. See docs/DEVICES.md.

## [0.1.0] - 2026-11-26

### Added
- Platform foundation: API, dashboard, and SDK packages (`@netpulse/core`, `@netpulse/node`) under the NetPulse name (built on an MIT-licensed base, see README Credits); removed hosted-cloud marketing pages, billing, affiliate, and release-mail tooling; new landing page and docs index.
- `TELEMETRY_*` -> `NETPULSE_*` environment variable rename with a one-release compatibility shim.

### Planned
- Phase 2: SNMP device monitoring (devices, poller, samples, device alert conditions).
- Phase 3: live dashboard updates over WebSockets.
- Phase 4: Redis Streams ingest, multi-instance fan-out, k6 load test.
- Phase 5: AI assistant and anomaly detection.
