import { describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import { decodeEntries, ensureConsumerGroup, insertBatch, processNextBatch, reclaimStale, resolveSampleWriterConfig } from "./sample-writer.js";
import { encodeStreamSample } from "./sample-sink.js";
import type { DeviceSampleInput } from "./device-samples.js";

const NOW = new Date("2026-11-28T10:00:00.000Z");
const config = { ...resolveSampleWriterConfig({} as NodeJS.ProcessEnv), consumer: "w1", batch: 500, blockMs: 10, claimIdleMs: 1000 };
const entry = (id: string, row: DeviceSampleInput) => [id, ["payload", encodeStreamSample(row, NOW)]] as [string, string[]];

/** Minimal prisma double: createMany + device.updateMany/findMany inside $transaction. */
function fakeDb(options: { failFirstWithFk?: boolean; knownDevices?: string[] } = {}) {
  const inserted: unknown[][] = [];
  let calls = 0;
  const tx = {
    deviceSample: {
      createMany: vi.fn(async ({ data }: { data: unknown[] }) => {
        calls++;
        if (options.failFirstWithFk && calls === 1) {
          throw new Prisma.PrismaClientKnownRequestError("fk", { code: "P2003", clientVersion: "6" });
        }
        inserted.push(data);
        return { count: data.length };
      }),
    },
    device: {
      updateMany: vi.fn(async () => ({ count: 1 })),
      findMany: vi.fn(async ({ where, select }: { where: { id: { in: string[] } }; select: Record<string, boolean> }) =>
        where.id.in.filter((id) => (options.knownDevices ?? where.id.in).includes(id)).map((id) => (select.project_id ? { id, project_id: "p1" } : { id }))
      ),
    },
  };
  return { inserted, prisma: { ...tx, $transaction: async (fn: (t: unknown) => Promise<unknown>) => fn(tx) } };
}

describe("ensureConsumerGroup", () => {
  it("creates the group with MKSTREAM and tolerates BUSYGROUP", async () => {
    const xgroup = vi.fn(async () => "OK");
    await ensureConsumerGroup({ xgroup } as never, config);
    expect(xgroup).toHaveBeenCalledWith("CREATE", config.stream, config.group, "$", "MKSTREAM");
    const busy = vi.fn(async () => { throw new Error("BUSYGROUP Consumer Group name already exists"); });
    await expect(ensureConsumerGroup({ xgroup: busy } as never, config)).resolves.toBeUndefined();
    const other = vi.fn(async () => { throw new Error("NOAUTH"); });
    await expect(ensureConsumerGroup({ xgroup: other } as never, config)).rejects.toThrow("NOAUTH");
  });
});

describe("decodeEntries", () => {
  it("keeps every id for ACK while counting malformed payloads", () => {
    const { rows, ids, malformed } = decodeEntries([entry("1-0", { deviceId: "a", reachable: true }), ["2-0", ["payload", "garbage"]], ["3-0", ["other", "x"]]]);
    expect(rows).toHaveLength(1);
    expect(ids).toEqual(["1-0", "2-0", "3-0"]);
    expect(malformed).toBe(2);
  });
});

describe("processNextBatch", () => {
  it("returns null on an empty read and ACKs only after the insert", async () => {
    const redis = { xreadgroup: vi.fn(async () => null), xack: vi.fn() };
    expect(await processNextBatch(redis as never, fakeDb().prisma as never, config)).toBeNull();
    expect(redis.xack).not.toHaveBeenCalled();
    expect(redis.xreadgroup).toHaveBeenCalledWith("GROUP", config.group, "w1", "COUNT", 500, "BLOCK", 10, "STREAMS", config.stream, ">");
  });

  it("writes a batch in one createMany, ACKs all ids and reports lag", async () => {
    const t0 = NOW.getTime();
    const entries = [entry(`${t0 - 2000}-0`, { deviceId: "a", reachable: true, latencyMs: 1 }), entry(`${t0 - 1000}-0`, { deviceId: "b", reachable: false })];
    const order: string[] = [];
    const db = fakeDb();
    db.prisma.deviceSample.createMany.mockImplementation(async ({ data }: { data: unknown[] }) => { order.push("insert"); db.inserted.push(data); return { count: data.length }; });
    const redis = { xreadgroup: vi.fn(async () => [[config.stream, entries]]), xack: vi.fn(async () => { order.push("ack"); return 2; }) };
    const result = await processNextBatch(redis as never, db.prisma as never, config, () => t0);
    expect(result).toMatchObject({ read: 2, inserted: 2, malformed: 0, acked: 2, lagMs: 2000 });
    expect(order).toEqual(["insert", "ack"]);
    expect(db.inserted[0]).toHaveLength(2);
    expect(redis.xack).toHaveBeenCalledWith(config.stream, config.group, `${t0 - 2000}-0`, `${t0 - 1000}-0`);
  });

  it("ACKs malformed entries so they never block the stream", async () => {
    const redis = { xreadgroup: vi.fn(async () => [[config.stream, [["9-0", ["payload", "nope"]]]]]), xack: vi.fn(async () => 1) };
    const result = await processNextBatch(redis as never, fakeDb().prisma as never, config);
    expect(result).toMatchObject({ read: 1, inserted: 0, malformed: 1, acked: 1 });
  });
});

describe("insertBatch", () => {
  it("drops rows whose device no longer exists after a foreign-key failure and retries", async () => {
    const db = fakeDb({ failFirstWithFk: true, knownDevices: ["a"] });
    const inserted = await insertBatch(db.prisma as never, [{ deviceId: "a", reachable: true, ts: NOW }, { deviceId: "gone", reachable: true, ts: NOW }]);
    expect(inserted).toBe(1);
    expect(db.inserted).toHaveLength(1);
    expect((db.inserted[0] as Array<{ device_id: string }>).map((r) => r.device_id)).toEqual(["a"]);
  });
  it("rethrows unrelated errors", async () => {
    const db = fakeDb();
    db.prisma.deviceSample.createMany.mockRejectedValueOnce(new Error("disk full"));
    await expect(insertBatch(db.prisma as never, [{ deviceId: "a", reachable: true, ts: NOW }])).rejects.toThrow("disk full");
  });
});

describe("reclaimStale", () => {
  it("claims only entries idle past the threshold that belong to other consumers, then writes and ACKs them", async () => {
    const pending = [["1-0", "dead", 5000, 1], ["2-0", "w1", 5000, 1], ["3-0", "dead", 10, 1]];
    const redis = {
      xpending: vi.fn(async () => pending),
      xclaim: vi.fn(async () => [entry("1-0", { deviceId: "a", reachable: true })]),
      xack: vi.fn(async () => 1),
    };
    const result = await reclaimStale(redis as never, fakeDb().prisma as never, config);
    expect(redis.xclaim).toHaveBeenCalledWith(config.stream, config.group, "w1", 1000, "1-0");
    expect(result).toMatchObject({ read: 1, inserted: 1, acked: 1 });
    expect(await reclaimStale({ ...redis, xpending: vi.fn(async () => []) } as never, fakeDb().prisma as never, config)).toBeNull();
  });
});

describe("resolveSampleWriterConfig", () => {
  it("reads and clamps env", () => {
    const c = resolveSampleWriterConfig({ NETPULSE_WRITER_BATCH: "50000", NETPULSE_WRITER_CONSUMER: "x", NETPULSE_SAMPLE_STREAM: "s" } as NodeJS.ProcessEnv);
    expect(c).toMatchObject({ batch: 10_000, consumer: "x", stream: "s", group: "writers" });
  });
});
