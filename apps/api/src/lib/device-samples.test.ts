import { describe, expect, it, vi } from "vitest";
import { insertDeviceSamples, latestPerDevice, queryDeviceSamples, resolveSampleWindow, truncateSampleError } from "./device-samples.js";
import { InMemorySampleEventBus, type SampleEvent } from "./sample-events.js";

const NOW = new Date("2026-11-28T10:00:00.000Z");

describe("truncateSampleError", () => {
  it("caps long messages and passes nulls through", () => {
    expect(truncateSampleError(null)).toBeNull();
    expect(truncateSampleError("")).toBeNull();
    expect(truncateSampleError("x".repeat(300))!.length).toBe(200);
  });
});

describe("latestPerDevice", () => {
  it("keeps the newest sample per device", () => {
    const older = new Date(NOW.getTime() - 1000);
    const latest = latestPerDevice(
      [
        { deviceId: "a", ts: NOW, reachable: true },
        { deviceId: "a", ts: older, reachable: false },
        { deviceId: "b", reachable: false },
      ],
      NOW
    );
    expect(latest.get("a")!.reachable).toBe(true);
    expect(latest.get("b")!.ts).toEqual(NOW);
  });
});

describe("insertDeviceSamples", () => {
  it("writes rows once, updates each device's last_* columns without moving backwards, and publishes after commit", async () => {
    const createMany = vi.fn(async ({ data }: { data: unknown[] }) => ({ count: data.length }));
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const findMany = vi.fn(async () => [{ id: "a", project_id: "p1" }, { id: "b", project_id: "p2" }]);
    const prisma = {
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({ deviceSample: { createMany }, device: { updateMany, findMany } }),
    };
    const bus = new InMemorySampleEventBus();
    const p1Events: SampleEvent[] = [];
    const p2Events: SampleEvent[] = [];
    bus.subscribe("p1", (e) => p1Events.push(e));
    bus.subscribe("p2", (e) => p2Events.push(e));
    const older = new Date(NOW.getTime() - 5000);
    const inserted = await insertDeviceSamples(
      prisma as never,
      [
        { deviceId: "a", ts: older, reachable: false, error: "timeout" },
        { deviceId: "a", ts: NOW, reachable: true, latencyMs: 3, uptimeSeconds: 42.9 },
        { deviceId: "b", reachable: false },
      ],
      NOW,
      bus
    );
    expect(inserted).toBe(3);
    expect(p1Events).toHaveLength(2);
    expect(p1Events[1]).toEqual({ type: "device.sample", projectId: "p1", deviceId: "a", ts: NOW.toISOString(), reachable: true, latencyMs: 3, packetLossPct: null, error: null });
    expect(p2Events).toEqual([{ type: "device.sample", projectId: "p2", deviceId: "b", ts: NOW.toISOString(), reachable: false, latencyMs: null, packetLossPct: null, error: null }]);
    expect(createMany).toHaveBeenCalledWith(expect.objectContaining({ skipDuplicates: true }));
    const rows = (createMany.mock.calls as unknown as Array<[{ data: Array<Record<string, unknown>> }]>)[0]![0].data;
    expect(rows[1]!.uptime_seconds).toBe(42n);
    expect(rows[2]!.ts).toEqual(NOW);
    expect(updateMany).toHaveBeenCalledTimes(2);
    type UpdateArgs = { where: Record<string, unknown> & { id: string }; data: Record<string, unknown> };
    const updates = updateMany.mock.calls as unknown as Array<[UpdateArgs]>;
    const aUpdate = updates.find((c) => c[0].where.id === "a")![0];
    expect(aUpdate.data).toMatchObject({ last_sample_at: NOW, last_reachable: true, last_latency_ms: 3, last_error: null });
    expect(aUpdate.where.OR).toEqual([{ last_sample_at: null }, { last_sample_at: { lte: NOW } }]);
  });

  it("is a no-op for an empty batch", async () => {
    const $transaction = vi.fn();
    expect(await insertDeviceSamples({ $transaction } as never, [])).toBe(0);
    expect($transaction).not.toHaveBeenCalled();
  });
});

describe("resolveSampleWindow", () => {
  it("defaults to the last 24 hours", () => {
    const w = resolveSampleWindow({ now: NOW });
    expect("error" in w).toBe(false);
    if (!("error" in w)) expect(w.to.getTime() - w.from.getTime()).toBe(24 * 3600 * 1000);
  });
  it("rejects inverted and oversized windows", () => {
    expect(resolveSampleWindow({ from: NOW, to: new Date(NOW.getTime() - 1) })).toEqual({ error: "from must be before to" });
    expect(resolveSampleWindow({ from: new Date(NOW.getTime() - 8 * 86400_000), to: NOW })).toEqual({ error: "Window exceeds 7 days" });
  });
});

describe("queryDeviceSamples", () => {
  it("returns raw points when no bucket is given", async () => {
    const findMany = vi.fn(async () => [{ ts: NOW, reachable: true, latency_ms: 1.5, packet_loss_pct: 0 }]);
    const points = await queryDeviceSamples({ deviceSample: { findMany }, $queryRaw: vi.fn() } as never, "d1", { now: NOW });
    expect(points).toEqual([{ ts: NOW.toISOString(), reachable: true, latency_ms: 1.5, packet_loss_pct: 0, samples: 1 }]);
  });

  it("downsamples through SQL when a bucket is given and validates it", async () => {
    const $queryRaw = vi.fn(async () => [{ bucket: NOW, reachable: false, latency_ms: "2.25", packet_loss_pct: null, samples: 10n }]);
    const points = await queryDeviceSamples({ deviceSample: { findMany: vi.fn() }, $queryRaw } as never, "d1", { now: NOW, bucketSeconds: 300 });
    expect(points).toEqual([{ ts: NOW.toISOString(), reachable: false, latency_ms: 2.25, packet_loss_pct: null, samples: 10 }]);
    const sql = ($queryRaw.mock.calls as unknown as Array<[{ strings: string[] }]>)[0]![0].strings.join("?");
    expect(sql).toContain('bool_and("reachable")');
    expect(sql).toContain("GROUP BY 1");
    expect(await queryDeviceSamples({ deviceSample: { findMany: vi.fn() }, $queryRaw } as never, "d1", { now: NOW, bucketSeconds: 5 })).toMatchObject({ error: expect.stringContaining("bucket") });
  });
});
