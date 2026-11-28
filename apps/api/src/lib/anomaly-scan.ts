/**
 * Anomaly scan (Phase 5): every few minutes, bucket the last 24 h of device latency / packet loss
 * and project error counts into 30-minute buckets and flag buckets that deviate from their trailing
 * baseline by z >= threshold. Rows are keyed deterministically so re-runs are idempotent; the
 * `ANOMALY_DETECTED` alert condition turns them into pages through the existing webhook path.
 */
import { createHash } from "node:crypto";
import { Prisma, type AnomalyKind, type PrismaClient } from "@prisma/client";
import {
  DEFAULT_ANOMALY_MIN_SAMPLES,
  DEFAULT_ANOMALY_THRESHOLD,
  DEFAULT_ANOMALY_WINDOW,
  detectAnomalies,
  type SeriesPoint,
} from "./anomaly-detection.js";

export const ANOMALY_SCAN_JOB = "anomaly-scan";
export const ANOMALY_BUCKET_MINUTES = 30;
/** Only buckets starting within this many buckets of "now" are written, so the first run does not backfill a day of history. */
export const ANOMALY_RECENT_BUCKETS = 6;

/**
 * Statistical significance is not operational significance: bucket averages are smooth, so a device
 * moving from 0.75 ms to 0.9 ms can score z > 3. A candidate must also clear these absolute floors.
 */
export const MIN_ABSOLUTE_CHANGE: Record<AnomalyKind, number> = {
  /** ms above the baseline mean. */
  LATENCY: 5,
  /** percentage points of packet loss above the baseline. */
  PACKET_LOSS: 5,
  /** errors per bucket above the baseline. */
  ERROR_RATE: 5,
};
/** Latency must also be at least this multiple of its baseline (a 5 ms rise on a 2 s baseline is nothing). */
export const MIN_LATENCY_RATIO = 1.5;

export function isOperationallySignificant(kind: AnomalyKind, value: number, mean: number): boolean {
  const delta = value - mean;
  if (delta < MIN_ABSOLUTE_CHANGE[kind]) return false;
  if (kind === "LATENCY" && mean > 0 && value < mean * MIN_LATENCY_RATIO) return false;
  return true;
}

export type AnomalyScanConfig = {
  window: number;
  threshold: number;
  minSamples: number;
  bucketMinutes: number;
  recentBuckets: number;
  /** Loop interval for the CLI (ms). */
  intervalMs: number;
};

export type AnomalyScanDb = Pick<PrismaClient, "device" | "anomaly" | "$queryRaw" | "scheduledJobHeartbeat" | "errorGroup">;

export type ProjectScanResult = { projectId: string; candidates: number; inserted: number };
export type AnomalyScanResult = { projects: number; candidates: number; inserted: number; ms: number };

function positiveNumber(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min) return fallback;
  return Math.min(n, max);
}

export function resolveAnomalyScanConfig(env: NodeJS.ProcessEnv = process.env): AnomalyScanConfig {
  return {
    window: Math.round(positiveNumber(env.NETPULSE_ANOMALY_WINDOW_BUCKETS, DEFAULT_ANOMALY_WINDOW, 2, 1000)),
    threshold: positiveNumber(env.NETPULSE_ANOMALY_Z_THRESHOLD, DEFAULT_ANOMALY_THRESHOLD, 1, 99),
    minSamples: Math.round(positiveNumber(env.NETPULSE_ANOMALY_MIN_SAMPLES, DEFAULT_ANOMALY_MIN_SAMPLES, 2, 1000)),
    bucketMinutes: Math.round(positiveNumber(env.NETPULSE_ANOMALY_BUCKET_MINUTES, ANOMALY_BUCKET_MINUTES, 1, 24 * 60)),
    recentBuckets: Math.round(positiveNumber(env.NETPULSE_ANOMALY_RECENT_BUCKETS, ANOMALY_RECENT_BUCKETS, 1, 1000)),
    intervalMs: Math.round(positiveNumber(env.NETPULSE_ANOMALY_SCAN_INTERVAL_MS, 5 * 60_000, 5_000, 24 * 3600_000)),
  };
}

/** Deterministic id: the same (project, device, kind, bucket) always maps to one row. */
export function anomalyId(projectId: string, deviceId: string | null, kind: AnomalyKind, ts: Date): string {
  const hex = createHash("sha256").update(`${projectId}|${deviceId ?? "-"}|${kind}|${ts.getTime()}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function anomalyScanIsStale(lastOkAt: Date | null | undefined, now: Date, config: Pick<AnomalyScanConfig, "intervalMs">): boolean {
  if (!lastOkAt) return true;
  return now.getTime() - lastOkAt.getTime() > Math.max(2 * 60_000, config.intervalMs * 3);
}

type DeviceBucketRow = { device_id: string; bucket: Date | string; latency_ms: number | string | null; packet_loss_pct: number | string | null };
type ErrorBucketRow = { bucket: Date | string; n: bigint | number | string };

function toNumber(v: number | string | bigint | null): number | null {
  if (v === null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Fill missing buckets with 0 so quiet periods count as a baseline of zero errors. */
export function fillBuckets(points: SeriesPoint[], from: Date, to: Date, bucketMs: number): SeriesPoint[] {
  const byTs = new Map(points.map((p) => [p.ts.getTime(), p.value]));
  const out: SeriesPoint[] = [];
  const start = Math.floor(from.getTime() / bucketMs) * bucketMs;
  for (let t = start; t <= to.getTime(); t += bucketMs) out.push({ ts: new Date(t), value: byTs.get(t) ?? 0 });
  return out;
}

export type AnomalyCandidate = {
  projectId: string;
  deviceId: string | null;
  kind: AnomalyKind;
  ts: Date;
  value: number;
  mean: number;
  stddev: number;
  z: number;
};

export async function collectProjectCandidates(
  prisma: Pick<PrismaClient, "$queryRaw">,
  projectId: string,
  config: AnomalyScanConfig,
  now: Date
): Promise<AnomalyCandidate[]> {
  const bucketSeconds = config.bucketMinutes * 60;
  const bucketMs = bucketSeconds * 1000;
  const from = new Date(now.getTime() - (config.window + config.recentBuckets) * bucketMs);
  const recentSince = now.getTime() - config.recentBuckets * bucketMs;
  const detectOptions = { window: config.window, threshold: config.threshold, minSamples: config.minSamples };
  const candidates: AnomalyCandidate[] = [];

  const deviceRows = await prisma.$queryRaw<DeviceBucketRow[]>(Prisma.sql`
    SELECT s."device_id",
           to_timestamp(floor(extract(epoch from s."ts") / ${bucketSeconds}) * ${bucketSeconds}) AS bucket,
           avg(s."latency_ms") AS latency_ms,
           avg(s."packet_loss_pct") AS packet_loss_pct
    FROM "DeviceSample" s
    JOIN "Device" d ON d."id" = s."device_id"
    WHERE d."project_id" = ${projectId} AND d."deleted_at" IS NULL AND s."ts" >= ${from}
    GROUP BY 1, 2
    ORDER BY 1, 2
  `);
  const perDevice = new Map<string, { latency: SeriesPoint[]; loss: SeriesPoint[] }>();
  for (const row of deviceRows) {
    const entry = perDevice.get(row.device_id) ?? { latency: [], loss: [] };
    const ts = new Date(row.bucket);
    const latency = toNumber(row.latency_ms);
    const loss = toNumber(row.packet_loss_pct);
    if (latency !== null) entry.latency.push({ ts, value: latency });
    if (loss !== null) entry.loss.push({ ts, value: loss });
    perDevice.set(row.device_id, entry);
  }
  for (const [deviceId, series] of perDevice) {
    for (const a of detectAnomalies(series.latency, detectOptions)) {
      // Only slow-downs page; a device getting faster is not an incident.
      if (a.z > 0 && a.ts.getTime() >= recentSince && isOperationallySignificant("LATENCY", a.value, a.mean)) candidates.push({ projectId, deviceId, kind: "LATENCY", ...a });
    }
    for (const a of detectAnomalies(series.loss, detectOptions)) {
      if (a.z > 0 && a.ts.getTime() >= recentSince && isOperationallySignificant("PACKET_LOSS", a.value, a.mean)) candidates.push({ projectId, deviceId, kind: "PACKET_LOSS", ...a });
    }
  }

  const errorRows = await prisma.$queryRaw<ErrorBucketRow[]>(Prisma.sql`
    SELECT to_timestamp(floor(extract(epoch from o."created_at") / ${bucketSeconds}) * ${bucketSeconds}) AS bucket,
           count(*)::bigint AS n
    FROM "ErrorOccurrence" o
    JOIN "ErrorGroup" g ON g."id" = o."error_group_id"
    WHERE g."project_id" = ${projectId} AND o."created_at" >= ${from}
    GROUP BY 1
    ORDER BY 1
  `);
  if (errorRows.length > 0) {
    const points = errorRows.map((r) => ({ ts: new Date(r.bucket), value: toNumber(r.n) ?? 0 }));
    const filled = fillBuckets(points, from, now, bucketMs);
    for (const a of detectAnomalies(filled, detectOptions)) {
      if (a.z > 0 && a.ts.getTime() >= recentSince && isOperationallySignificant("ERROR_RATE", a.value, a.mean)) candidates.push({ projectId, deviceId: null, kind: "ERROR_RATE", ...a });
    }
  }
  return candidates;
}

export async function scanProject(prisma: AnomalyScanDb, projectId: string, config: AnomalyScanConfig, now: Date): Promise<ProjectScanResult> {
  const candidates = await collectProjectCandidates(prisma, projectId, config, now);
  if (candidates.length === 0) return { projectId, candidates: 0, inserted: 0 };
  const result = await prisma.anomaly.createMany({
    data: candidates.map((c) => ({
      id: anomalyId(c.projectId, c.deviceId, c.kind, c.ts),
      project_id: c.projectId,
      device_id: c.deviceId,
      kind: c.kind,
      ts: c.ts,
      value: c.value,
      mean: c.mean,
      stddev: c.stddev,
      z: c.z,
    })),
    skipDuplicates: true,
  });
  return { projectId, candidates: candidates.length, inserted: result.count };
}

/** Projects worth scanning: those with a live device or recent error telemetry. */
export async function listScanProjects(prisma: Pick<PrismaClient, "device" | "errorGroup">, since: Date): Promise<string[]> {
  const [withDevices, withErrors] = await Promise.all([
    prisma.device.findMany({ where: { deleted_at: null }, distinct: ["project_id"], select: { project_id: true } }),
    prisma.errorGroup.findMany({ where: { last_seen: { gte: since } }, distinct: ["project_id"], select: { project_id: true } }),
  ]);
  return [...new Set([...withDevices, ...withErrors].map((r) => r.project_id))];
}

export async function writeAnomalyScanHeartbeat(prisma: Pick<PrismaClient, "scheduledJobHeartbeat">, at: Date): Promise<void> {
  await prisma.scheduledJobHeartbeat.upsert({
    where: { job: ANOMALY_SCAN_JOB },
    create: { job: ANOMALY_SCAN_JOB, last_ok_at: at },
    update: { last_ok_at: at },
  });
}

export async function runAnomalyScan(prisma: AnomalyScanDb, config: AnomalyScanConfig, now: Date = new Date()): Promise<AnomalyScanResult> {
  const started = Date.now();
  const since = new Date(now.getTime() - (config.window + config.recentBuckets) * config.bucketMinutes * 60_000);
  const projects = await listScanProjects(prisma, since);
  let candidates = 0;
  let inserted = 0;
  for (const projectId of projects) {
    const r = await scanProject(prisma, projectId, config, now);
    candidates += r.candidates;
    inserted += r.inserted;
  }
  await writeAnomalyScanHeartbeat(prisma, now);
  return { projects: projects.length, candidates, inserted, ms: Date.now() - started };
}
