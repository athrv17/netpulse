import { beforeEach, describe, expect, it, vi } from "vitest";
import { MockLanguageModelV2 } from "ai/test";
import {
  buildIncidentContext,
  clampIncidentWindow,
  generateIncidentSummary,
  INCIDENT_SYSTEM_PROMPT,
  incidentContextIsEmpty,
  renderIncidentDigest,
  resetIncidentSummaryCache,
} from "./incident-summary.js";

const NOW = new Date("2026-11-28T12:00:00.000Z");
const DEV = "11111111-1111-4111-8111-111111111111";

function prismaWith(data: { anomalies?: unknown[]; alerts?: unknown[]; unreachable?: unknown[] }) {
  return {
    anomaly: { findMany: vi.fn(async () => data.anomalies ?? []) },
    alertEvent: { findMany: vi.fn(async () => data.alerts ?? []) },
    device: { findMany: vi.fn(async () => data.unreachable ?? []) },
  };
}

const busy = {
  anomalies: [{ kind: "LATENCY", ts: new Date("2026-11-28T11:30:00.000Z"), value: 412.4, mean: 11.2, z: 9.1, device: { name: "core-sw-01" } }],
  alerts: [{ fired_at: new Date("2026-11-28T11:35:00.000Z"), title: "Core down", body: "core-sw-01 unreachable, page ops@example.com" }],
  unreachable: [{ name: "core-sw-01", host: "10.0.0.1", last_sample_at: new Date("2026-11-28T11:59:00.000Z"), last_error: "snmp: timeout" }],
};

function model(text: string) {
  return new MockLanguageModelV2({
    doGenerate: async () => ({
      content: [{ type: "text", text }],
      finishReason: "stop",
      usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
      warnings: [],
    }),
  });
}

beforeEach(() => resetIncidentSummaryCache());

describe("incident context and digest", () => {
  it("clamps the window", () => {
    expect(clampIncidentWindow(undefined)).toBe(60);
    expect(clampIncidentWindow(1)).toBe(5);
    expect(clampIncidentWindow(1e9)).toBe(7 * 24 * 60);
  });

  it("queries only the project and renders device names, scrubbed text and no ids", async () => {
    const prisma = prismaWith(busy);
    const ctx = await buildIncidentContext(prisma as never, "p1", 60, NOW);
    expect(prisma.anomaly.findMany.mock.calls[0]![0]).toMatchObject({ where: { project_id: "p1" } });
    expect(prisma.device.findMany.mock.calls[0]![0]).toMatchObject({ where: { project_id: "p1", deleted_at: null, enabled: true, last_reachable: false } });
    expect(incidentContextIsEmpty(ctx)).toBe(false);
    const digest = renderIncidentDigest(ctx);
    expect(digest).toContain("core-sw-01");
    expect(digest).toContain("latency (ms) 412 vs baseline 11.2 (z=9.1)");
    expect(digest).toContain("Core down");
    expect(digest).not.toContain("ops@example.com");
    expect(digest).not.toContain(DEV);
    expect(digest).not.toMatch(/snmp_secret|community/i);
  });

  it("renders an explicit empty digest", async () => {
    const ctx = await buildIncidentContext(prismaWith({}) as never, "p1", 60, NOW);
    expect(incidentContextIsEmpty(ctx)).toBe(true);
    expect(renderIncidentDigest(ctx)).toContain("Anomalies: none.");
  });
});

describe("generateIncidentSummary", () => {
  it("skips the model when nothing happened", async () => {
    const m = model("unused");
    const result = await generateIncidentSummary(prismaWith({}) as never, m, { projectId: "p1", windowMinutes: 60 }, NOW);
    expect(result).toMatchObject({ usedModel: false, cached: false, windowMinutes: 60, counts: { anomalies: 0, alerts: 0, unreachable: 0 } });
    expect(result.summary).toContain("Nothing to summarise");
    expect(m.doGenerateCalls).toHaveLength(0);
  });

  it("sends the digest with the NOC system prompt and caches for 10 minutes per project + window", async () => {
    const m = model("Impact: core-sw-01 down.\nTimeline: ...\nLikely cause: ...\nNext steps: ...");
    const prisma = prismaWith(busy);
    const first = await generateIncidentSummary(prisma as never, m, { projectId: "p1", windowMinutes: 60 }, NOW);
    expect(first).toMatchObject({ usedModel: true, cached: false, counts: { anomalies: 1, alerts: 1, unreachable: 1 } });
    expect(first.summary).toContain("core-sw-01");
    const call = m.doGenerateCalls[0]!;
    const system = call.prompt.find((p) => p.role === "system");
    expect(system?.content).toBe(INCIDENT_SYSTEM_PROMPT);
    const user = call.prompt.find((p) => p.role === "user");
    expect(JSON.stringify(user)).toContain("core-sw-01");
    expect(JSON.stringify(user)).not.toContain("ops@example.com");

    const second = await generateIncidentSummary(prisma as never, m, { projectId: "p1", windowMinutes: 60 }, new Date(NOW.getTime() + 5 * 60_000));
    expect(second.cached).toBe(true);
    expect(m.doGenerateCalls).toHaveLength(1);

    await generateIncidentSummary(prisma as never, m, { projectId: "p1", windowMinutes: 120 }, NOW);
    await generateIncidentSummary(prisma as never, m, { projectId: "p2", windowMinutes: 60 }, NOW);
    expect(m.doGenerateCalls).toHaveLength(3);

    const expired = await generateIncidentSummary(prisma as never, m, { projectId: "p1", windowMinutes: 60 }, new Date(NOW.getTime() + 11 * 60_000));
    expect(expired.cached).toBe(false);
    expect(m.doGenerateCalls).toHaveLength(4);
  });
});
