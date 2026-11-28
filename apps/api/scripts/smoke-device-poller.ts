import "../src/lib/env-compat.js";
/**
 * Dev smoke: `pnpm --filter api exec tsx scripts/smoke-device-poller.ts`
 * Creates a throwaway org/project with one device pointing at a local TCP port, runs one poller
 * tick against the real database, prints the stored sample, then deletes everything it created.
 * Requires DATABASE_URL and CHECKIN_ENCRYPTION_KEY. Pass --keep to leave the rows for the dashboard.
 */
import { randomUUID } from "node:crypto";
import { prisma } from "../src/lib/db.js";
import { createDevice } from "../src/lib/devices.js";
import { resolvePollerConfig, runPollerTick } from "../src/lib/device-poller.js";

const KEEP = process.argv.includes("--keep");
const port = Number(process.env.SMOKE_TCP_PORT ?? 5432);

async function main() {
  const org = await prisma.organization.create({
    data: { name: `smoke-${randomUUID().slice(0, 8)}`, projects: { create: { name: "Smoke", slug: randomUUID() } } },
    include: { projects: true },
  });
  const projectId = org.projects[0]!.id;
  try {
    const created = await createDevice(
      prisma,
      projectId,
      { name: "local-postgres", host: "127.0.0.1", type: "SERVER", snmpVersion: "V2C", snmpPort: 1161, community: "public", pollIntervalSeconds: 30, latencyTcpPort: port, enabled: true },
      25
    );
    if (!created.ok) throw new Error(created.error);
    const config = { ...resolvePollerConfig(), snmpTimeoutMs: 1500, latencyCount: 2 };
    const tick = await runPollerTick(prisma, config, "smoke-worker");
    const device = await prisma.device.findUniqueOrThrow({ where: { id: created.device.id } });
    const samples = await prisma.deviceSample.findMany({ where: { device_id: device.id } });
    const heartbeat = await prisma.scheduledJobHeartbeat.findUnique({ where: { job: "device-poller" } });
    console.log(JSON.stringify({
      tick,
      device: { last_reachable: device.last_reachable, last_latency_ms: device.last_latency_ms, last_error: device.last_error, next_poll_at: device.next_poll_at, lease_owner: device.lease_owner },
      samples: samples.map((s) => ({ reachable: s.reachable, latency_ms: s.latency_ms, packet_loss_pct: s.packet_loss_pct, uptime_seconds: s.uptime_seconds === null ? null : Number(s.uptime_seconds), error: s.error })),
      heartbeat: heartbeat?.last_ok_at ?? null,
    }, null, 2));
  } finally {
    if (!KEEP) await prisma.organization.delete({ where: { id: org.id } });
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
