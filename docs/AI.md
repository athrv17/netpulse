# AI assistant, anomaly detection and incident summaries (Phase 5)

Three features share one LLM configuration. Everything is scoped to the signed-in user's project, the model only ever sees device names and numbers, and the provider is swappable by changing three environment variables.

```
NETPULSE_AI_BASE_URL=http://127.0.0.1:11434/v1   # any OpenAI-compatible chat endpoint
NETPULSE_AI_API_KEY=                             # required by hosted providers; Ollama ignores it
NETPULSE_AI_MODEL=qwen2.5:7b                     # must support tool calling
```

Unset `NETPULSE_AI_BASE_URL` or `NETPULSE_AI_MODEL` and the AI routes answer `503`, the dashboard shows how to enable them, and anomaly detection keeps working on its own (it is pure statistics, no model involved).

## Providers

| Provider | `NETPULSE_AI_BASE_URL` | `NETPULSE_AI_MODEL` | Cost |
|---|---|---|---|
| Ollama, local | `http://127.0.0.1:11434/v1` | `qwen2.5:7b` (used for the verification below), `llama3.1:8b` | free; needs ~5 GB disk, a GPU helps |
| OpenAI | `https://api.openai.com/v1` | `gpt-4o-mini` | per token |
| Groq | `https://api.groq.com/openai/v1` | `llama-3.3-70b-versatile` | per token / free tier |
| Any vLLM / LiteLLM / Azure OpenAI gateway | its `/v1` URL | its model name | depends |

The API uses the Vercel AI SDK (`ai` v5) with `@ai-sdk/openai-compatible`, so no provider-specific code exists.

Ollama without Docker or admin rights (what produced the results below): unzip the `ollama-windows-amd64.zip` release anywhere, then

```
set OLLAMA_MODELS=<folder for weights>
ollama serve
ollama pull qwen2.5:7b
```

With Docker: `docker compose --profile ai up` starts an `ollama` service on `11434`; pull the model once with `docker compose exec ollama ollama pull qwen2.5:7b`.

## 1. Assistant chat

`POST /api/ai/chat` (session + `X-Project-Id`, rate limit `RATE_LIMIT_AI_MAX`, default 30/min) streams a Vercel UI-message stream. The dashboard page `/dashboard/assistant` uses `useChat` through a Next route handler (`app/api/ai/chat/route.ts`) that forwards the HttpOnly session cookie, so the browser never talks to the API or sees provider details. A sparkle button in the top bar opens it from any page.

The model answers only through tools (`apps/api/src/lib/ai-tools.ts`). Every tool is bound to the authenticated project when the request starts; the model never passes a project id, and any device id it supplies is checked to belong to that project before a query runs:

| Tool | Returns |
|---|---|
| `listDevices` | name, host, type, status (up/down/pending/disabled), last latency, last error |
| `getDeviceSamples` | bucketed reachability / latency / packet loss for one device |
| `getDeviceUptime` | percent of reachable polls over the window |
| `listRecentAlerts` | alert events fired in the window |
| `getErrorSummary` | error occurrence total and most recent error groups |
| `listAnomalies` | anomaly rows with z-scores |

Windows are clamped to 7 days and results to 200 rows. Free-text fields (error messages, alert bodies, device error strings) pass through the PII scrubber. Tool parts replayed by the browser are dropped before they reach the model; it re-queries instead of trusting client-supplied "results". Each chat turn writes an `ai.chat` audit event (no prompt text is stored). Tool calls render as cards in the transcript; a `getDeviceSamples` card embeds the device's latency sparkline.

## 2. Anomaly detection

`pnpm --filter api anomaly-scan` (every 5 minutes by default, `--once` for one pass) buckets the last 24 hours into 30-minute buckets per device (`latency_ms`, `packet_loss_pct`) and per project (error occurrences, zero-filled) and compares each bucket with the trailing 48 buckets:

- z = (value − mean) / max(stddev, 2 % of mean); |z| ≥ `NETPULSE_ANOMALY_Z_THRESHOLD` (3) with at least 12 baseline buckets.
- Only increases are kept (a device getting faster is not an incident), and only buckets inside the last 6 so the first run does not backfill history.
- A candidate must also be operationally significant: at least +5 ms **and** 1.5× the baseline for latency, +5 percentage points for packet loss, +5 errors per bucket for the error rate. Bucket averages are smooth enough that 0.75 ms → 0.9 ms scores z > 3; nobody should be paged for that.

Rows land in `Anomaly` with a deterministic id derived from (project, device, kind, bucket), so re-runs are idempotent (`createMany … skipDuplicates`). The job writes the `anomaly-scan` heartbeat; the dashboard shows a warning when it is stale. Retention prunes anomalies with the same cutoff as device samples.

`/dashboard/anomalies` lists rows with a severity badge (z ≥ 4 high, ≥ 6 severe); the Devices page shows an "N anomalies" pill next to affected devices. The alert condition `ANOMALY_DETECTED { kinds?, minZ = 3, windowMinutes }` fires through the existing rule → webhook / e-mail path and links to the anomalies page.

## 3. Incident summaries

`POST /api/ai/incident-summary { windowMinutes }` gathers anomalies, alert events and currently unreachable devices for the window, renders a plain-text digest (device names and hosts only, PII-scrubbed, no ids or secrets) and asks the model for **Impact / Timeline / Likely cause / Next steps** in ≤ 200 words, citing devices by name. Results are cached per project + window for 10 minutes, in Redis when `REDIS_URL` is set so the cache is shared by every API instance behind the load balancer (found by clicking twice behind Nginx and landing on two instances), in memory otherwise. When the window is empty no model call is made. The "Summarise incident" button on the anomalies page shows the result split into its sections. Audit action `ai.incident_summary`.

## Verification (2026-11-28, Ollama 0.40, qwen2.5:7b on an NVIDIA T550 4 GB)

Seeded 26 h of ~0.75 ms latency for the demo device `local-postgres` and 20 minutes of 380–420 ms, then:

- `anomaly-scan --once` → two `LATENCY` rows: the seeded spike bucket (334 ms vs 0.87 ms baseline, z capped at 99) and one earlier real bucket where the poller had measured 6.1 ms against a 0.76 ms baseline. Before the significance floor the same run also flagged three 0.75 → 0.9 ms buckets; after it, none. The loop re-ran every minute with `inserted: 0`, confirming idempotency.
- `/dashboard/anomalies` (through Nginx to the two API instances): both rows rendered with "z ≥99" severe badges. "Summarise incident" took 32 s on the local model and returned Impact / Timeline / Likely cause / Next steps naming `local-postgres` and both bucket times.
- `/dashboard/assistant`: "Any anomalies in the last 24 hours?" produced a `listAnomalies` tool card ("Found 2 anomalies over 1440 min") and an answer listing both spikes with their times and z-scores. Two model calls, 11 s and 16 s.
- `/dashboard/devices`: `local-postgres` carries a "2 anomalies in the last 24 hours" badge linking to the anomalies page.
- Audit log: one `ai.chat` and one `ai.incident_summary` row for the project; no prompt text stored.
- Tests: `anomaly-detection`, `anomaly-scan`, `ai-provider`, `ai-tools`, `incident-summary`, `routes/ai-chat` (mocked model through `ai/test`, including a tool-call round trip), `alert-rules.anomaly`, dashboard `AssistantPanel`, `AnomaliesClient`, `anomalies` helpers.

Local 7B models are slow (10–40 s per answer on this laptop) and occasionally skip a tool call; a hosted model answers in 2–5 s and follows the tool instructions more reliably. Swapping is an env change.

## Swapping to a paid provider later

1. Set `NETPULSE_AI_BASE_URL`, `NETPULSE_AI_API_KEY`, `NETPULSE_AI_MODEL` for the new provider.
2. Restart the API. Nothing else changes; `GET /api/ai/status` shows the model and provider host (never the key).
3. Lower `RATE_LIMIT_AI_MAX` if cost matters; each chat turn can mean up to `NETPULSE_AI_MAX_STEPS` (6) model calls.
