import "../lib/env-compat.js";
/**
 * CLI: `pnpm --filter api sample-writer [-- --once]`
 * Requires `DATABASE_URL` and `REDIS_URL`. Drains the Redis sample stream into Postgres in batches
 * as a member of the `writers` consumer group. Run as many copies as you need throughput.
 */
import { prisma } from "../lib/db.js";
import { createRedisClient } from "../lib/redis.js";
import { setSampleEventBus } from "../lib/sample-events.js";
import { PostgresSampleEventBus, resolveSampleBusKind } from "../lib/sample-events-postgres.js";
import { ensureConsumerGroup, processNextBatch, reclaimStale, resolveSampleWriterConfig, writeWriterHeartbeat } from "../lib/sample-writer.js";

const ONCE = process.argv.includes("--once");

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(`Usage: pnpm --filter api sample-writer [-- --once]

Options:
  --once      Drain one batch (plus stale reclaims) and exit
  --help, -h  Show this help

Environment:
  DATABASE_URL, REDIS_URL
  NETPULSE_SAMPLE_STREAM (default netpulse:samples)
  NETPULSE_WRITER_GROUP (default writers)
  NETPULSE_WRITER_CONSUMER (default <hostname>-<pid>)
  NETPULSE_WRITER_BATCH (default 500)
  NETPULSE_WRITER_BLOCK_MS (default 1000)
  NETPULSE_WRITER_CLAIM_IDLE_MS (default 60000)
`);
  process.exit(0);
}

const config = resolveSampleWriterConfig();
// Samples written here must still reach API WebSocket clients.
if (resolveSampleBusKind() === "postgres") setSampleEventBus(new PostgresSampleEventBus(prisma, process.env.DATABASE_URL));

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => { stopping = true; });

async function main(): Promise<void> {
  const redis = createRedisClient();
  await ensureConsumerGroup(redis, config);
  console.log(JSON.stringify({ ok: true, job: "sample-writer", config, at: new Date().toISOString() }));
  let lastHeartbeat = 0;
  let lastReclaim = 0;
  while (!stopping) {
    try {
      const nowMs = Date.now();
      if (nowMs - lastReclaim >= config.claimIdleMs) {
        lastReclaim = nowMs;
        const reclaimed = await reclaimStale(redis, prisma, config);
        if (reclaimed) console.log(JSON.stringify({ ok: true, reclaimed: true, ...reclaimed, at: new Date().toISOString() }));
      }
      const result = await processNextBatch(redis, prisma, config);
      if (result) console.log(JSON.stringify({ ok: true, ...result, at: new Date().toISOString() }));
      if (nowMs - lastHeartbeat >= 5000) {
        lastHeartbeat = nowMs;
        await writeWriterHeartbeat(prisma);
      }
    } catch (error) {
      console.error(JSON.stringify({ ok: false, job: "sample-writer", error: error instanceof Error ? error.message : String(error) }));
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (ONCE) break;
  }
  await redis.quit().catch(() => undefined);
  await prisma.$disconnect();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
