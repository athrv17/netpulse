import { hostname } from "node:os";
import { Prisma, type Device, type PrismaClient } from "@prisma/client";
import { DEFAULT_LATENCY_TCP_PORT, decryptDeviceSecret } from "./devices.js";
import type { DeviceSampleInput } from "./device-samples.js";
import { storeDeviceSamples } from "./sample-sink.js";
import { probeSnmp, type SnmpProbeResult, type SnmpTarget } from "./snmp-probe.js";
import { probeLatency, resolveLatencyProbeMode, type LatencyProbeResult } from "./latency-probe.js";
import { evaluateAlertRulesForProject } from "./alert-rules.js";

export const DEVICE_POLLER_JOB = "device-poller";

export type PollerConfig = {
  tickMs: number;
  batch: number;
  concurrency: number;
  leaseMs: number;
  snmpTimeoutMs: number;
  latencyTimeoutMs: number;
  latencyCount: number;
  evaluateRulesOnPoll: boolean;
};

function intEnv(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export function resolvePollerConfig(env: NodeJS.ProcessEnv = process.env): PollerConfig {
  return {
    tickMs: intEnv(env, "NETPULSE_POLLER_TICK_MS", 1000, 100, 60_000),
    batch: intEnv(env, "NETPULSE_POLLER_BATCH", 50, 1, 1000),
    concurrency: intEnv(env, "NETPULSE_POLLER_CONCURRENCY", 25, 1, 500),
    leaseMs: intEnv(env, "NETPULSE_POLLER_LEASE_MS", 20_000, 5_000, 600_000),
    snmpTimeoutMs: intEnv(env, "NETPULSE_SNMP_TIMEOUT_MS", 2000, 200, 30_000),
    latencyTimeoutMs: intEnv(env, "NETPULSE_LATENCY_TIMEOUT_MS", 1000, 100, 10_000),
    latencyCount: intEnv(env, "NETPULSE_LATENCY_COUNT", 4, 1, 10),
    evaluateRulesOnPoll: env.NETPULSE_DEVICE_RULES_EVALUATE_ON_POLL === "true",
  };
}

export function defaultWorkerId(): string {
  return `${hostname()}-${process.pid}`;
}

type PollerDb = Pick<PrismaClient, "device" | "deviceSample" | "$transaction" | "$queryRaw" | "scheduledJobHeartbeat">;

/**
 * Claim due devices with `FOR UPDATE SKIP LOCKED` so several poller instances never double-poll.
 * A device whose lease expired (crashed worker) becomes claimable again.
 */
export async function claimDueDevices(
  prisma: Pick<PrismaClient, "$transaction" | "$queryRaw" | "device">,
  input: { workerId: string; now: Date; batch: number; leaseMs: number }
): Promise<Device[]> {
  const leaseExpiresAt = new Date(input.now.getTime() + input.leaseMs);
  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT "id"
      FROM "Device"
      WHERE "enabled" = true
        AND "deleted_at" IS NULL
        AND "next_poll_at" IS NOT NULL
        AND "next_poll_at" <= ${input.now}
        AND ("lease_expires_at" IS NULL OR "lease_expires_at" < ${input.now})
      ORDER BY "next_poll_at" ASC
      LIMIT ${input.batch}
      FOR UPDATE SKIP LOCKED
    `);
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    await tx.device.updateMany({ where: { id: { in: ids } }, data: { lease_owner: input.workerId, lease_expires_at: leaseExpiresAt } });
    return tx.device.findMany({ where: { id: { in: ids } } });
  });
}

/** Advance the schedule and drop the lease. No-op when another worker re-claimed the row after our lease expired. */
export async function releaseDevice(
  prisma: Pick<PrismaClient, "device">,
  device: Pick<Device, "id" | "poll_interval_seconds">,
  workerId: string,
  now: Date
): Promise<boolean> {
  const result = await prisma.device.updateMany({
    where: { id: device.id, lease_owner: workerId },
    data: { next_poll_at: new Date(now.getTime() + device.poll_interval_seconds * 1000), lease_owner: null, lease_expires_at: null },
  });
  return result.count === 1;
}

export type PollDeps = {
  probeSnmp: (target: SnmpTarget, options: { timeoutMs: number }) => Promise<SnmpProbeResult>;
  probeLatency: (host: string, options: { tcpPort: number; count: number; timeoutMs: number }) => Promise<LatencyProbeResult>;
};

export const defaultPollDeps: PollDeps = {
  probeSnmp,
  probeLatency: (host, options) => probeLatency(host, { ...options, mode: resolveLatencyProbeMode() }),
};

/** Build one sample for a device. SNMP answering, or the latency probe connecting, both count as reachable. */
export async function pollDevice(device: Device, config: Pick<PollerConfig, "snmpTimeoutMs" | "latencyTimeoutMs" | "latencyCount">, deps: PollDeps, now = new Date()): Promise<DeviceSampleInput> {
  let secret;
  try {
    secret = decryptDeviceSecret(device.snmp_secret_encrypted);
  } catch (error) {
    return { deviceId: device.id, ts: now, reachable: false, error: `credentials: ${error instanceof Error ? error.message : String(error)}` };
  }
  const tcpPort = device.latency_tcp_port ?? DEFAULT_LATENCY_TCP_PORT[device.type];
  const [snmpResult, latencyResult] = await Promise.allSettled([
    deps.probeSnmp({ host: device.host, port: device.snmp_port, version: device.snmp_version, secret }, { timeoutMs: config.snmpTimeoutMs }),
    deps.probeLatency(device.host, { tcpPort, count: config.latencyCount, timeoutMs: config.latencyTimeoutMs }),
  ]);
  const snmpOut: SnmpProbeResult =
    snmpResult.status === "fulfilled" ? snmpResult.value : { uptimeSeconds: null, ifOperStatus: null, error: String(snmpResult.reason) };
  const latencyOut: LatencyProbeResult =
    latencyResult.status === "fulfilled"
      ? latencyResult.value
      : { reachable: false, latencyMs: null, packetLossPct: 100, error: String(latencyResult.reason) };
  const snmpOk = snmpOut.error === null && (snmpOut.uptimeSeconds !== null || snmpOut.ifOperStatus !== null);
  const reachable = snmpOk || latencyOut.reachable;
  const errors = [snmpOut.error ? `snmp: ${snmpOut.error}` : null, latencyOut.error ? `latency: ${latencyOut.error}` : null].filter(Boolean);
  return {
    deviceId: device.id,
    ts: now,
    reachable,
    uptimeSeconds: snmpOut.uptimeSeconds,
    ifOperStatus: snmpOut.ifOperStatus,
    latencyMs: latencyOut.latencyMs,
    packetLossPct: latencyOut.packetLossPct,
    error: errors.length ? errors.join("; ") : null,
  };
}

async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await fn(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

export type PollerTickResult = { claimed: number; inserted: number; unreachable: number; flipped: number; durationMs: number };

export async function writePollerHeartbeat(prisma: Pick<PrismaClient, "scheduledJobHeartbeat">, now: Date): Promise<void> {
  await prisma.scheduledJobHeartbeat.upsert({
    where: { job: DEVICE_POLLER_JOB },
    create: { job: DEVICE_POLLER_JOB, last_ok_at: now },
    update: { last_ok_at: now },
  });
}

/** A poller is stale when no tick completed within two tick intervals plus the lease window. */
export function pollerIsStale(lastOkAt: Date | null | undefined, now: Date, config: Pick<PollerConfig, "tickMs" | "leaseMs">): boolean {
  if (!lastOkAt) return true;
  return now.getTime() - lastOkAt.getTime() > Math.max(60_000, config.tickMs * 2 + config.leaseMs);
}

export async function runPollerTick(
  prisma: PollerDb,
  config: PollerConfig,
  workerId: string,
  deps: PollDeps = defaultPollDeps,
  now = new Date(),
  evaluateRules: (prisma: PrismaClient, projectId: string) => Promise<unknown> = (p, projectId) => evaluateAlertRulesForProject(p, projectId, "scheduled")
): Promise<PollerTickResult> {
  const started = Date.now();
  const devices = await claimDueDevices(prisma, { workerId, now, batch: config.batch, leaseMs: config.leaseMs });
  let inserted = 0;
  let unreachable = 0;
  const flippedProjects = new Set<string>();
  if (devices.length > 0) {
    const samples = await mapWithConcurrency(devices, config.concurrency, (device) => pollDevice(device, config, deps, new Date()));
    for (let i = 0; i < devices.length; i++) {
      const sample = samples[i]!;
      const device = devices[i]!;
      if (!sample.reachable) unreachable += 1;
      if (device.last_reachable !== null && device.last_reachable !== sample.reachable) flippedProjects.add(device.project_id);
    }
    inserted = await storeDeviceSamples(prisma, samples, now);
    const releasedAt = new Date();
    await Promise.all(devices.map((device) => releaseDevice(prisma, device, workerId, releasedAt)));
  }
  await writePollerHeartbeat(prisma, new Date());
  if (config.evaluateRulesOnPoll && flippedProjects.size > 0) {
    for (const projectId of flippedProjects) {
      try {
        await evaluateRules(prisma as PrismaClient, projectId);
      } catch (error) {
        console.error(JSON.stringify({ ok: false, job: DEVICE_POLLER_JOB, projectId, error: error instanceof Error ? error.message : String(error) }));
      }
    }
  }
  return { claimed: devices.length, inserted, unreachable, flipped: flippedProjects.size, durationMs: Date.now() - started };
}
