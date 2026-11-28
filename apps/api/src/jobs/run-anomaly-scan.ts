import "../lib/env-compat.js";
/**
 * CLI: `pnpm --filter api anomaly-scan [-- --once]`
 * Buckets device latency / packet loss and project error counts, flags z-score outliers into
 * `Anomaly`, and writes the `anomaly-scan` heartbeat. Idempotent: re-running never duplicates rows.
 */
import { prisma } from "../lib/db.js";
import { resolveAnomalyScanConfig, runAnomalyScan } from "../lib/anomaly-scan.js";

const ONCE = process.argv.includes("--once");

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(`Usage: pnpm --filter api anomaly-scan [-- --once]

Options:
  --once      Run one scan and exit
  --help, -h  Show this help

Environment:
  DATABASE_URL
  NETPULSE_ANOMALY_Z_THRESHOLD (default 3)
  NETPULSE_ANOMALY_WINDOW_BUCKETS (default 48 = 24 h of 30-minute buckets)
  NETPULSE_ANOMALY_MIN_SAMPLES (default 12)
  NETPULSE_ANOMALY_BUCKET_MINUTES (default 30)
  NETPULSE_ANOMALY_SCAN_INTERVAL_MS (default 300000)
`);
  process.exit(0);
}

const config = resolveAnomalyScanConfig();
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => { stopping = true; });

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function main(): Promise<void> {
  console.log(JSON.stringify({ ok: true, job: "anomaly-scan", config, at: new Date().toISOString() }));
  while (!stopping) {
    const started = Date.now();
    try {
      const result = await runAnomalyScan(prisma, config);
      console.log(JSON.stringify({ ok: true, ...result, at: new Date().toISOString() }));
    } catch (error) {
      console.error(JSON.stringify({ ok: false, job: "anomaly-scan", error: error instanceof Error ? error.message : String(error) }));
    }
    if (ONCE) break;
    const elapsed = Date.now() - started;
    if (elapsed < config.intervalMs) await sleep(config.intervalMs - elapsed);
  }
  await prisma.$disconnect();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
