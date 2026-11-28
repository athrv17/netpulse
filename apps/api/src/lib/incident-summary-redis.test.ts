import { describe, expect, it, vi } from "vitest";
import { MockLanguageModelV2 } from "ai/test";
import { INCIDENT_SUMMARY_KEY_PREFIX, RedisIncidentSummaryCache } from "./incident-summary-redis.js";
import { generateIncidentSummary, resetIncidentSummaryCache, setIncidentSummaryCache, type IncidentSummaryResult } from "./incident-summary.js";

const NOW = new Date("2026-11-28T12:00:00.000Z");

/** Fake Redis shared by two "instances": GET / SET PX with expiry. */
function fakeRedis() {
  const store = new Map<string, { value: string; expiresAt: number }>();
  let clock = NOW.getTime();
  return {
    tick(ms: number) { clock += ms; },
    get: vi.fn(async (key: string) => {
      const found = store.get(key);
      if (!found || found.expiresAt <= clock) { store.delete(key); return null; }
      return found.value;
    }),
    set: vi.fn(async (key: string, value: string, _px: string, ttl: number) => { store.set(key, { value, expiresAt: clock + ttl }); return "OK"; }),
    del: vi.fn(async () => 1),
    keys: () => [...store.keys()],
  };
}

const result: IncidentSummaryResult = {
  summary: "Impact: x", windowMinutes: 60, generatedAt: NOW.toISOString(), cached: false, usedModel: true, counts: { anomalies: 1, alerts: 0, unreachable: 0 },
};

describe("RedisIncidentSummaryCache", () => {
  it("round-trips under a prefixed key with a PX ttl and expires", async () => {
    const redis = fakeRedis();
    const cache = new RedisIncidentSummaryCache(redis as never);
    await cache.set("p1:60", result, 600_000, NOW);
    expect(redis.keys()).toEqual([`${INCIDENT_SUMMARY_KEY_PREFIX}p1:60`]);
    expect(redis.set).toHaveBeenCalledWith(`${INCIDENT_SUMMARY_KEY_PREFIX}p1:60`, JSON.stringify(result), "PX", 600_000);
    expect(await cache.get("p1:60", NOW)).toEqual(result);
    redis.tick(600_001);
    expect(await cache.get("p1:60", NOW)).toBeNull();
    expect(await cache.get("missing", NOW)).toBeNull();
  });

  it("ignores corrupt values", async () => {
    const redis = fakeRedis();
    await redis.set(`${INCIDENT_SUMMARY_KEY_PREFIX}p1:60`, "{not json", "PX", 1000);
    expect(await new RedisIncidentSummaryCache(redis as never).get("p1:60", NOW)).toBeNull();
  });

  it("a summary generated on one instance is served cached by another sharing the Redis", async () => {
    const redis = fakeRedis();
    const prisma = {
      anomaly: { findMany: vi.fn(async () => [{ kind: "LATENCY", ts: NOW, value: 400, mean: 1, z: 99, device: { name: "core" } }]) },
      alertEvent: { findMany: vi.fn(async () => []) },
      device: { findMany: vi.fn(async () => []) },
    } as never;
    const model = new MockLanguageModelV2({
      doGenerate: async () => ({ content: [{ type: "text", text: "Impact: core slow." }], finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, warnings: [] }),
    });
    try {
      // Instance A
      setIncidentSummaryCache(new RedisIncidentSummaryCache(redis as never));
      const first = await generateIncidentSummary(prisma, model, { projectId: "p1", windowMinutes: 60 }, NOW);
      expect(first.cached).toBe(false);
      // Instance B: a different process with its own (new) cache object but the same Redis.
      setIncidentSummaryCache(new RedisIncidentSummaryCache(redis as never));
      const second = await generateIncidentSummary(prisma, model, { projectId: "p1", windowMinutes: 60 }, new Date(NOW.getTime() + 60_000));
      expect(second.cached).toBe(true);
      expect(second.summary).toBe("Impact: core slow.");
      expect(model.doGenerateCalls).toHaveLength(1);
    } finally {
      resetIncidentSummaryCache();
    }
  });

  it("falls back to a fresh model call when Redis errors", async () => {
    const prisma = {
      anomaly: { findMany: vi.fn(async () => [{ kind: "LATENCY", ts: NOW, value: 400, mean: 1, z: 99, device: { name: "core" } }]) },
      alertEvent: { findMany: vi.fn(async () => []) },
      device: { findMany: vi.fn(async () => []) },
    } as never;
    const model = new MockLanguageModelV2({
      doGenerate: async () => ({ content: [{ type: "text", text: "ok" }], finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, warnings: [] }),
    });
    const broken = { get: vi.fn(async () => { throw new Error("ECONNREFUSED"); }), set: vi.fn(async () => { throw new Error("ECONNREFUSED"); }), del: vi.fn() };
    try {
      setIncidentSummaryCache(new RedisIncidentSummaryCache(broken as never));
      const out = await generateIncidentSummary(prisma, model, { projectId: "p1", windowMinutes: 60 }, NOW);
      expect(out).toMatchObject({ cached: false, usedModel: true, summary: "ok" });
    } finally {
      resetIncidentSummaryCache();
    }
  });
});
