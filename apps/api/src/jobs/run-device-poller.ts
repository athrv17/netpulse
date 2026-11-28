import "../lib/env-compat.js";
/**
 * CLI: `pnpm --filter api device-poller [-- --once]`
 * Requires `DATABASE_URL` and `CHECKIN_ENCRYPTION_KEY`. Claims due devices, probes SNMP + latency,
 * stores DeviceSample rows and advances each device's schedule. Safe to run several instances.
 */
import { prisma } from "../lib/db.js";
import { defaultWorkerId, resolvePollerConfig, runPollerTick } from "../lib/device-poller.js";
import { setSampleEventBus } from "../lib/sample-events.js";
import { PostgresSampleEventBus, resolveSampleBusKind } from "../lib/sample-events-postgres.js";

const ONCE = process.argv.includes("--once");

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(`Usage: pnpm --filter api device-poller [-- --once]

Options:
  --once      Run one tick and exit
  --help, -h  Show this help

Environment:
  DATABASE_URL, CHECKIN_ENCRYPTION_KEY
  NETPULSE_POLLER_TICK_MS (default 1000)
  NETPULSE_POLLER_BATCH (default 50)
  NETPULSE_POLLER_CONCURRENCY (default 25)
  NETPULSE_POLLER_LEASE_MS (default 20000)
  NETPULSE_SNMP_TIMEOUT_MS (default 2000)
  NETPULSE_LATENCY_PROBE=tcp|ping (default tcp)
  NETPULSE_LATENCY_TIMEOUT_MS (default 1000)
  NETPULSE_LATENCY_COUNT (default 4)
  NETPULSE_DEVICE_RULES_EVALUATE_ON_POLL=true to evaluate alert rules when a device flips state
`);
  process.exit(0);
}

const config = resolvePollerConfig();
const workerId = defaultWorkerId();
// Publish-only: samples stored here reach API WebSocket clients through Postgres NOTIFY.
if (resolveSampleBusKind() === "postgres") setSampleEventBus(new PostgresSampleEventBus(prisma, process.env.DATABASE_URL));
let stopping = false;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    // Stop claiming; the in-flight tick finishes and releases its leases.
    stopping = true;
  });
}

async function main(): Promise<void> {
  console.log(JSON.stringify({ ok: true, job: "device-poller", workerId, config, at: new Date().toISOString() }));
  while (!stopping) {
    const started = Date.now();
    try {
      const result = await runPollerTick(prisma, config, workerId);
      if (result.claimed > 0 || ONCE) console.log(JSON.stringify({ ok: true, ...result, at: new Date().toISOString() }));
    } catch (error) {
      console.error(JSON.stringify({ ok: false, job: "device-poller", error: error instanceof Error ? error.message : String(error) }));
    }
    if (ONCE) break;
    const elapsed = Date.now() - started;
    if (elapsed < config.tickMs) await sleep(config.tickMs - elapsed);
  }
  await prisma.$disconnect();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
