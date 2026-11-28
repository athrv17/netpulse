import { Prisma, type PrismaClient } from "@prisma/client";
import { getSampleEventBus, type SampleEventBus } from "./sample-events.js";

/**
 * Single write seam for device telemetry. The poller and `POST /ingest/device-samples`
 * both call insertDeviceSamples; Phase 4 swaps the body for a Redis Stream sink.
 */
export type DeviceSampleInput = {
  deviceId: string;
  ts?: Date;
  reachable: boolean;
  uptimeSeconds?: number | null;
  ifOperStatus?: Record<string, string> | null;
  latencyMs?: number | null;
  packetLossPct?: number | null;
  error?: string | null;
};

export const MAX_SAMPLE_ERROR_LENGTH = 200;
export const MAX_SAMPLE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_SAMPLE_WINDOW_MS = 24 * 60 * 60 * 1000;
export const MAX_RAW_SAMPLES = 2000;
export const MIN_BUCKET_SECONDS = 15;

type SampleDb = Pick<PrismaClient, "deviceSample" | "device" | "$transaction">;

export function truncateSampleError(error: string | null | undefined): string | null {
  if (!error) return null;
  return error.length > MAX_SAMPLE_ERROR_LENGTH ? `${error.slice(0, MAX_SAMPLE_ERROR_LENGTH - 1)}…` : error;
}

/** Latest sample per device wins for the denormalised Device.last_* columns. */
export function latestPerDevice(rows: DeviceSampleInput[], now: Date): Map<string, DeviceSampleInput & { ts: Date }> {
  const latest = new Map<string, DeviceSampleInput & { ts: Date }>();
  for (const row of rows) {
    const ts = row.ts ?? now;
    const current = latest.get(row.deviceId);
    if (!current || ts.getTime() >= current.ts.getTime()) latest.set(row.deviceId, { ...row, ts });
  }
  return latest;
}

export async function insertDeviceSamples(
  prisma: SampleDb,
  rows: DeviceSampleInput[],
  now = new Date(),
  bus: SampleEventBus = getSampleEventBus()
): Promise<number> {
  if (rows.length === 0) return 0;
  const data: Prisma.DeviceSampleCreateManyInput[] = rows.map((row) => ({
    device_id: row.deviceId,
    ts: row.ts ?? now,
    reachable: row.reachable,
    uptime_seconds: row.uptimeSeconds === null || row.uptimeSeconds === undefined ? null : BigInt(Math.trunc(row.uptimeSeconds)),
    if_oper_status: row.ifOperStatus ?? Prisma.JsonNull,
    latency_ms: row.latencyMs ?? null,
    packet_loss_pct: row.packetLossPct ?? null,
    error: truncateSampleError(row.error),
  }));
  const latest = latestPerDevice(rows, now);
  const { inserted, projectByDevice } = await prisma.$transaction(async (tx) => {
    const inserted = await tx.deviceSample.createMany({ data, skipDuplicates: true });
    const owners = await tx.device.findMany({
      where: { id: { in: [...latest.keys()] } },
      select: { id: true, project_id: true },
    });
    const projectByDevice = new Map(owners.map((d) => [d.id, d.project_id] as const));
    for (const [deviceId, sample] of latest) {
      await tx.device.updateMany({
        // Never move last_* backwards when an older agent batch arrives after a newer poll.
        where: { id: deviceId, OR: [{ last_sample_at: null }, { last_sample_at: { lte: sample.ts } }] },
        data: {
          last_sample_at: sample.ts,
          last_reachable: sample.reachable,
          last_latency_ms: sample.latencyMs ?? null,
          last_error: truncateSampleError(sample.error),
        },
      });
    }
    return { inserted: inserted.count, projectByDevice };
  });
  // Publish after commit so a subscriber never sees a sample the transaction rolled back.
  for (const row of rows) {
    const projectId = projectByDevice.get(row.deviceId);
    if (!projectId) continue;
    bus.publish({
      type: "device.sample",
      projectId,
      deviceId: row.deviceId,
      ts: (row.ts ?? now).toISOString(),
      reachable: row.reachable,
      latencyMs: row.latencyMs ?? null,
      packetLossPct: row.packetLossPct ?? null,
      error: truncateSampleError(row.error),
    });
  }
  return inserted;
}

export type DeviceSamplePoint = {
  ts: string;
  reachable: boolean;
  latency_ms: number | null;
  packet_loss_pct: number | null;
  /** Number of raw samples folded into this point (1 for raw rows). */
  samples: number;
};

export type SampleQuery = { from?: Date; to?: Date; bucketSeconds?: number | null; now?: Date };

export function resolveSampleWindow(query: SampleQuery): { from: Date; to: Date } | { error: string } {
  const now = query.now ?? new Date();
  const to = query.to ?? now;
  const from = query.from ?? new Date(to.getTime() - DEFAULT_SAMPLE_WINDOW_MS);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) return { error: "Invalid from/to" };
  if (from.getTime() >= to.getTime()) return { error: "from must be before to" };
  if (to.getTime() - from.getTime() > MAX_SAMPLE_WINDOW_MS) return { error: "Window exceeds 7 days" };
  return { from, to };
}

type BucketRow = { bucket: Date; reachable: boolean; latency_ms: number | null; packet_loss_pct: number | null; samples: bigint | number };

export async function queryDeviceSamples(
  prisma: Pick<PrismaClient, "deviceSample" | "$queryRaw">,
  deviceId: string,
  query: SampleQuery
): Promise<DeviceSamplePoint[] | { error: string }> {
  const window = resolveSampleWindow(query);
  if ("error" in window) return window;
  const bucket = query.bucketSeconds ?? null;
  if (bucket !== null) {
    if (!Number.isInteger(bucket) || bucket < MIN_BUCKET_SECONDS) return { error: `bucket must be an integer >= ${MIN_BUCKET_SECONDS}` };
    // Epoch flooring instead of date_bin() so Postgres 13 self-hosts keep working.
    const rows = await prisma.$queryRaw<BucketRow[]>(Prisma.sql`
      SELECT to_timestamp(floor(extract(epoch from "ts") / ${bucket}) * ${bucket}) AS bucket,
             bool_and("reachable") AS reachable,
             avg("latency_ms") AS latency_ms,
             avg("packet_loss_pct") AS packet_loss_pct,
             count(*)::bigint AS samples
      FROM "DeviceSample"
      WHERE "device_id" = ${deviceId} AND "ts" >= ${window.from} AND "ts" < ${window.to}
      GROUP BY 1
      ORDER BY 1 ASC
    `);
    return rows.map((r) => ({
      ts: new Date(r.bucket).toISOString(),
      reachable: r.reachable,
      latency_ms: r.latency_ms === null ? null : Number(r.latency_ms),
      packet_loss_pct: r.packet_loss_pct === null ? null : Number(r.packet_loss_pct),
      samples: Number(r.samples),
    }));
  }
  const rows = await prisma.deviceSample.findMany({
    where: { device_id: deviceId, ts: { gte: window.from, lt: window.to } },
    orderBy: { ts: "asc" },
    take: MAX_RAW_SAMPLES,
    select: { ts: true, reachable: true, latency_ms: true, packet_loss_pct: true },
  });
  return rows.map((r) => ({ ts: r.ts.toISOString(), reachable: r.reachable, latency_ms: r.latency_ms, packet_loss_pct: r.packet_loss_pct, samples: 1 }));
}

/** Percent of samples in the window that were reachable; null when there are none. */
export async function deviceUptimePercent(
  prisma: Pick<PrismaClient, "deviceSample">,
  deviceId: string,
  windowMinutes: number,
  now = new Date()
): Promise<number | null> {
  const since = new Date(now.getTime() - windowMinutes * 60_000);
  const [total, up] = await Promise.all([
    prisma.deviceSample.count({ where: { device_id: deviceId, ts: { gte: since } } }),
    prisma.deviceSample.count({ where: { device_id: deviceId, ts: { gte: since }, reachable: true } }),
  ]);
  if (total === 0) return null;
  return Math.round((up / total) * 1000) / 10;
}

export async function latestInterfaceStatus(
  prisma: Pick<PrismaClient, "deviceSample">,
  deviceId: string
): Promise<{ ts: string; interfaces: Record<string, string> } | null> {
  const row = await prisma.deviceSample.findFirst({
    where: { device_id: deviceId, if_oper_status: { not: Prisma.JsonNull } },
    orderBy: { ts: "desc" },
    select: { ts: true, if_oper_status: true },
  });
  if (!row) return null;
  return { ts: row.ts.toISOString(), interfaces: (row.if_oper_status ?? {}) as Record<string, string> };
}
