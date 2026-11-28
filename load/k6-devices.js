/**
 * k6 load test: 10,000 simulated devices each report once per 30 s cycle through
 * POST /ingest/device-samples, 100 devices per request.
 *
 *   pnpm --filter api seed:load-devices            # writes load/devices.json + load/k6.env
 *   k6 run --env API_URL=http://localhost:8080 --env API_KEY=tt_live_... load/k6-devices.js
 *
 * Env: API_URL (default http://localhost:8080), API_KEY (required), DURATION (default 5m),
 *      BATCH (default 100), CYCLE_SECONDS (default 30).
 */
import http from "k6/http";
import { check } from "k6";
import { Trend, Counter } from "k6/metrics";

const API = __ENV.API_URL || "http://localhost:8080";
const KEY = __ENV.API_KEY;
const DEVICES = JSON.parse(open("./devices.json"));
const BATCH = Number(__ENV.BATCH || 100);
const CYCLE = Number(__ENV.CYCLE_SECONDS || 30);
const requestsPerCycle = Math.ceil(DEVICES.length / BATCH);

export const samplesSent = new Counter("samples_sent");
export const acceptMs = new Trend("ingest_accept_ms", true);

export const options = {
  scenarios: {
    report: {
      executor: "constant-arrival-rate",
      rate: requestsPerCycle,
      timeUnit: `${CYCLE}s`,
      duration: __ENV.DURATION || "5m",
      preAllocatedVUs: 20,
      maxVUs: 200,
    },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    http_req_duration: ["p(95)<300"],
  },
};

export default function () {
  if (!KEY) throw new Error("API_KEY env is required (see load/k6.env)");
  const start = (__ITER * BATCH) % DEVICES.length;
  const now = Date.now();
  const samples = DEVICES.slice(start, start + BATCH).map((deviceId, i) => ({
    deviceId,
    ts: new Date(now - i).toISOString(),
    reachable: Math.random() > 0.02,
    latencyMs: Math.round((2 + Math.random() * 40) * 100) / 100,
    packetLossPct: Math.random() < 0.05 ? 25 : 0,
    uptimeSeconds: 86400 + __ITER,
  }));
  const res = http.post(`${API}/ingest/device-samples`, JSON.stringify({ samples }), {
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${KEY}` },
    tags: { name: "device-samples" },
  });
  acceptMs.add(res.timings.duration);
  if (check(res, { "204 accepted": (r) => r.status === 204 })) samplesSent.add(samples.length);
}
