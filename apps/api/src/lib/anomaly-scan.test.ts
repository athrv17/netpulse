import { describe, expect, it, vi } from "vitest";
import {
  ANOMALY_SCAN_JOB,
  isOperationallySignificant,
  anomalyId,
  anomalyScanIsStale,
  collectProjectCandidates,
  fillBuckets,
  listScanProjects,
  resolveAnomalyScanConfig,
  runAnomalyScan,
  scanProject,
} from "./anomaly-scan.js";

const NOW = new Date("2026-11-28T12:00:00.000Z");
const BUCKET = 30 * 60_000;
const DEV = "11111111-1111-4111-8111-111111111111";
const config = { ...resolveAnomalyScanConfig({}), minSamples: 12 };

/** Tagged-template or Prisma.sql call: the SQL text is in `.strings` (Prisma.Sql) or the first arg. */
function sqlText(call: unknown[]): string {
  const first = call[0] as { strings?: string[] } | string[];
  const strings = Array.isArray(first) ? first : (first.strings ?? []);
  return strings.join("?");
}

function bucketRows(deviceId: string, latencies: number[]) {
  const start = NOW.getTime() - latencies.length * BUCKET;
  return latencies.map((latency_ms, i) => ({ device_id: deviceId, bucket: new Date(start + i * BUCKET).toISOString(), latency_ms, packet_loss_pct: "0" }));
}

describe("config and ids", () => {
  it("reads env with defaults and clamps", () => {
    expect(resolveAnomalyScanConfig({})).toEqual({ window: 48, threshold: 3, minSamples: 12, bucketMinutes: 30, recentBuckets: 6, intervalMs: 300_000 });
    expect(resolveAnomalyScanConfig({ NETPULSE_ANOMALY_Z_THRESHOLD: "2.5", NETPULSE_ANOMALY_WINDOW_BUCKETS: "24", NETPULSE_ANOMALY_SCAN_INTERVAL_MS: "10" }))
      .toMatchObject({ threshold: 2.5, window: 24, intervalMs: 300_000 });
    expect(resolveAnomalyScanConfig({ NETPULSE_ANOMALY_Z_THRESHOLD: "abc" }).threshold).toBe(3);
  });

  it("anomalyId is deterministic, uuid-shaped and distinct per key", () => {
    const ts = new Date(NOW);
    const a = anomalyId("p1", DEV, "LATENCY", ts);
    expect(a).toBe(anomalyId("p1", DEV, "LATENCY", new Date(NOW)));
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(a).not.toBe(anomalyId("p1", null, "LATENCY", ts));
    expect(a).not.toBe(anomalyId("p1", DEV, "PACKET_LOSS", ts));
    expect(a).not.toBe(anomalyId("p1", DEV, "LATENCY", new Date(NOW.getTime() + 1)));
  });

  it("stale heartbeat detection", () => {
    expect(anomalyScanIsStale(null, NOW, config)).toBe(true);
    expect(anomalyScanIsStale(new Date(NOW.getTime() - 60_000), NOW, config)).toBe(false);
    expect(anomalyScanIsStale(new Date(NOW.getTime() - 16 * 60_000), NOW, config)).toBe(true);
  });

  it("isOperationallySignificant needs an absolute change and, for latency, a 1.5x rise", () => {
    expect(isOperationallySignificant("LATENCY", 0.9, 0.75)).toBe(false);
    expect(isOperationallySignificant("LATENCY", 2005, 2000)).toBe(false);
    expect(isOperationallySignificant("LATENCY", 12, 2)).toBe(true);
    expect(isOperationallySignificant("PACKET_LOSS", 4, 0)).toBe(false);
    expect(isOperationallySignificant("PACKET_LOSS", 30, 0)).toBe(true);
    expect(isOperationallySignificant("ERROR_RATE", 6, 2)).toBe(false);
    expect(isOperationallySignificant("ERROR_RATE", 90, 2)).toBe(true);
  });

  it("fillBuckets zero-fills gaps on bucket boundaries", () => {
    const from = new Date(NOW.getTime() - 3 * BUCKET);
    const filled = fillBuckets([{ ts: new Date(NOW.getTime() - BUCKET), value: 7 }], from, NOW, BUCKET);
    expect(filled.map((p) => p.value)).toEqual([0, 0, 7, 0]);
    expect(filled[0]!.ts.getTime()).toBe(from.getTime());
  });
});

describe("collectProjectCandidates", () => {
  it("flags a recent latency spike for one device and scopes SQL to the project", async () => {
    const latencies = [...Array.from({ length: 48 }, (_, i) => 10 + (i % 2)), 250];
    const queryRaw = vi.fn(async (q: unknown) => (sqlText([q]).includes("DeviceSample") ? bucketRows(DEV, latencies) : []));
    const out = await collectProjectCandidates({ $queryRaw: queryRaw } as never, "p1", config, NOW);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ projectId: "p1", deviceId: DEV, kind: "LATENCY", value: 250 });
    expect(out[0]!.z).toBeGreaterThan(3);
    const sql = sqlText(queryRaw.mock.calls[0]!);
    expect(sql).toContain('d."project_id" = ?');
    expect(sql).toContain('d."deleted_at" IS NULL');
    const values = (queryRaw.mock.calls[0]![0] as { values: unknown[] }).values;
    expect(values).toContain("p1");
  });

  it("ignores old anomalies, faster-than-usual buckets, sub-floor wobbles and quiet projects", async () => {
    // Spike 20 buckets ago (outside recentBuckets=6), a statistically-significant-but-tiny 0.75 -> 0.9 step, then a drop at the end.
    const latencies = [...Array.from({ length: 40 }, (_, i) => 10 + (i % 2)), 250, ...Array.from({ length: 18 }, (_, i) => 10 + (i % 2)), 12.5, 0.1];
    const queryRaw = vi.fn(async (q: unknown) => (sqlText([q]).includes("DeviceSample") ? bucketRows(DEV, latencies) : []));
    const out = await collectProjectCandidates({ $queryRaw: queryRaw } as never, "p1", config, NOW);
    expect(out).toEqual([]);
  });

  it("flags a project error-rate spike from zero-filled buckets", async () => {
    const queryRaw = vi.fn(async (q: unknown) => {
      if (sqlText([q]).includes("DeviceSample")) return [];
      // 3 scattered small buckets in the past and a burst in the latest bucket.
      return [
        { bucket: new Date(NOW.getTime() - 30 * BUCKET).toISOString(), n: 1n },
        { bucket: new Date(NOW.getTime() - 20 * BUCKET).toISOString(), n: 2n },
        { bucket: new Date(NOW.getTime() - 10 * BUCKET).toISOString(), n: 1n },
        { bucket: new Date(Math.floor(NOW.getTime() / BUCKET) * BUCKET).toISOString(), n: 90n },
      ];
    });
    const out = await collectProjectCandidates({ $queryRaw: queryRaw } as never, "p1", config, NOW);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ deviceId: null, kind: "ERROR_RATE", value: 90 });
  });
});

describe("scanProject / runAnomalyScan", () => {
  it("inserts candidates with deterministic ids and skipDuplicates, then writes the heartbeat", async () => {
    const latencies = [...Array.from({ length: 48 }, (_, i) => 10 + (i % 2)), 250];
    const createMany = vi.fn(async ({ data }: { data: unknown[] }) => ({ count: data.length }));
    const upsert = vi.fn(async () => ({}));
    const prisma = {
      $queryRaw: vi.fn(async (q: unknown) => (sqlText([q]).includes("DeviceSample") ? bucketRows(DEV, latencies) : [])),
      anomaly: { createMany },
      device: { findMany: vi.fn(async () => [{ project_id: "p1" }]) },
      errorGroup: { findMany: vi.fn(async () => [{ project_id: "p1" }, { project_id: "p2" }]) },
      scheduledJobHeartbeat: { upsert },
    };
    const result = await runAnomalyScan(prisma as never, config, NOW);
    expect(result).toMatchObject({ projects: 2, candidates: 2, inserted: 2 });
    const row = createMany.mock.calls[0]![0].data[0] as Record<string, unknown>;
    expect(row).toMatchObject({ project_id: "p1", device_id: DEV, kind: "LATENCY", value: 250 });
    expect(row.id).toBe(anomalyId("p1", DEV, "LATENCY", row.ts as Date));
    expect(createMany.mock.calls[0]![0]).toMatchObject({ skipDuplicates: true });
    expect(upsert).toHaveBeenCalledWith({ where: { job: ANOMALY_SCAN_JOB }, create: { job: ANOMALY_SCAN_JOB, last_ok_at: NOW }, update: { last_ok_at: NOW } });
  });

  it("does nothing for a project without candidates", async () => {
    const createMany = vi.fn();
    const prisma = { $queryRaw: vi.fn(async () => []), anomaly: { createMany } };
    expect(await scanProject(prisma as never, "p1", config, NOW)).toEqual({ projectId: "p1", candidates: 0, inserted: 0 });
    expect(createMany).not.toHaveBeenCalled();
  });

  it("listScanProjects unions device and error projects", async () => {
    const prisma = {
      device: { findMany: vi.fn(async () => [{ project_id: "a" }, { project_id: "b" }]) },
      errorGroup: { findMany: vi.fn(async () => [{ project_id: "b" }, { project_id: "c" }]) },
    };
    expect((await listScanProjects(prisma as never, NOW)).sort()).toEqual(["a", "b", "c"]);
  });
});
