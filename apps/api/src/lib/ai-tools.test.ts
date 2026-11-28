import { describe, expect, it, vi } from "vitest";
import { AI_TOOL_MAX_ROWS, AI_TOOL_MAX_WINDOW_MINUTES, AI_TOOL_NAMES, buildAiTools, clampRows, clampWindowMinutes } from "./ai-tools.js";

const NOW = new Date("2026-11-28T12:00:00.000Z");
const DEV = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

type AnyTool = { execute: (input: unknown, ctx: unknown) => Promise<unknown>; inputSchema: { safeParse: (v: unknown) => { success: boolean } } };
const ctx = { toolCallId: "t1", messages: [] };

function fakePrisma() {
  return {
    device: {
      findFirst: vi.fn(async ({ where }: { where: { id: string; project_id: string } }) =>
        where.id === DEV && where.project_id === "p1" ? { id: DEV, name: "core-sw-01", host: "10.0.0.1", type: "SWITCH", enabled: true } : null
      ),
      findMany: vi.fn(async () => [
        { id: DEV, name: "core-sw-01", host: "10.0.0.1", type: "SWITCH", enabled: true, last_sample_at: NOW, last_reachable: false, last_latency_ms: null, last_error: "snmp timeout, contact admin@example.com" },
        { id: OTHER, name: "ap-1", host: "10.0.0.2", type: "AP", enabled: false, last_sample_at: null, last_reachable: null, last_latency_ms: null, last_error: null },
      ]),
    },
    deviceSample: { count: vi.fn(async ({ where }: { where: { reachable?: boolean } }) => (where.reachable ? 3 : 4)), findMany: vi.fn(async () => []) },
    $queryRaw: vi.fn(async () => [{ bucket: NOW.toISOString(), reachable: true, latency_ms: "12.3456", packet_loss_pct: "0", samples: 2n }]),
    alertEvent: { findMany: vi.fn(async () => [{ id: "a1", rule: "ALERT_RULE", title: "Core down", body: "mail me at ops@example.com", fired_at: NOW, href: "/dashboard/devices" }]) },
    errorGroup: { findMany: vi.fn(async () => [{ id: "g1", message: "TypeError for user@example.com", app: "web", environment: "prod", occurrences: 9, first_seen: NOW, last_seen: NOW, resolved_at: null }]) },
    errorOccurrence: { count: vi.fn(async () => 42) },
    anomaly: { findMany: vi.fn(async () => [{ id: "an1", kind: "LATENCY", ts: NOW, value: 250.123, mean: 10.456, stddev: 1.2, z: 8.7654, device: { id: DEV, name: "core-sw-01" } }]) },
  };
}

describe("clamps", () => {
  it("window and rows stay inside the allowed range", () => {
    expect(clampWindowMinutes(undefined)).toBe(60);
    expect(clampWindowMinutes(1)).toBe(5);
    expect(clampWindowMinutes(10_000_000)).toBe(AI_TOOL_MAX_WINDOW_MINUTES);
    expect(clampWindowMinutes(Number.NaN)).toBe(60);
    expect(clampRows(undefined)).toBe(50);
    expect(clampRows(5000)).toBe(AI_TOOL_MAX_ROWS);
    expect(clampRows(0)).toBe(1);
  });
});

describe("buildAiTools", () => {
  it("exposes exactly the documented tools", () => {
    const tools = buildAiTools(fakePrisma() as never, "p1", () => NOW);
    expect(Object.keys(tools).sort()).toEqual([...AI_TOOL_NAMES].sort());
  });

  it("listDevices scopes to the project, derives status and scrubs error text", async () => {
    const prisma = fakePrisma();
    const tools = buildAiTools(prisma as never, "p1", () => NOW) as Record<string, AnyTool>;
    const out = (await tools.listDevices!.execute({}, ctx)) as { count: number; devices: Array<Record<string, unknown>> };
    expect(out.count).toBe(2);
    expect(out.devices[0]).toMatchObject({ name: "core-sw-01", status: "down" });
    expect(out.devices[0]!.lastError).not.toContain("admin@example.com");
    expect(out.devices[1]).toMatchObject({ status: "disabled" });
    expect(prisma.device.findMany.mock.calls[0]![0]).toMatchObject({ where: { project_id: "p1", deleted_at: null }, take: AI_TOOL_MAX_ROWS });
    await tools.listDevices!.execute({ onlyDown: true }, ctx);
    expect(prisma.device.findMany.mock.calls[1]![0]).toMatchObject({ where: { last_reachable: false } });
  });

  it("device tools reject ids outside the project and never query samples for them", async () => {
    const prisma = fakePrisma();
    const tools = buildAiTools(prisma as never, "p1", () => NOW) as Record<string, AnyTool>;
    expect(await tools.getDeviceSamples!.execute({ deviceId: OTHER, windowMinutes: 60 }, ctx)).toEqual({ error: "Unknown device in this project" });
    expect(await tools.getDeviceUptime!.execute({ deviceId: OTHER }, ctx)).toEqual({ error: "Unknown device in this project" });
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(prisma.deviceSample.count).not.toHaveBeenCalled();
    // Other project, same device id: also unknown.
    const foreign = buildAiTools(prisma as never, "p2", () => NOW) as Record<string, AnyTool>;
    expect(await foreign.getDeviceUptime!.execute({ deviceId: DEV }, ctx)).toEqual({ error: "Unknown device in this project" });
  });

  it("getDeviceSamples clamps the window, buckets and rounds", async () => {
    const prisma = fakePrisma();
    const tools = buildAiTools(prisma as never, "p1", () => NOW) as Record<string, AnyTool>;
    const out = (await tools.getDeviceSamples!.execute({ deviceId: DEV, windowMinutes: 999_999 }, ctx)) as Record<string, unknown>;
    expect(out).toMatchObject({ windowMinutes: AI_TOOL_MAX_WINDOW_MINUTES, bucketMinutes: 420, device: { name: "core-sw-01" } });
    expect((out.points as Array<{ latencyMs: number }>)[0]!.latencyMs).toBe(12.35);
    expect(tools.getDeviceSamples!.inputSchema.safeParse({ deviceId: "nope" }).success).toBe(false);
  });

  it("getDeviceUptime computes percent over the window", async () => {
    const tools = buildAiTools(fakePrisma() as never, "p1", () => NOW) as Record<string, AnyTool>;
    expect(await tools.getDeviceUptime!.execute({ deviceId: DEV, windowMinutes: 30 }, ctx)).toEqual({ device: { id: DEV, name: "core-sw-01" }, windowMinutes: 30, uptimePercent: 75 });
  });

  it("alerts, errors and anomalies are project scoped, limited and PII-scrubbed", async () => {
    const prisma = fakePrisma();
    const tools = buildAiTools(prisma as never, "p1", () => NOW) as Record<string, AnyTool>;
    const alerts = (await tools.listRecentAlerts!.execute({ windowMinutes: 60, limit: 9999 }, ctx)) as { alerts: Array<{ body: string }> };
    expect(alerts.alerts[0]!.body).not.toContain("ops@example.com");
    expect(prisma.alertEvent.findMany.mock.calls[0]![0]).toMatchObject({ where: { project_id: "p1" }, take: AI_TOOL_MAX_ROWS });

    const errors = (await tools.getErrorSummary!.execute({}, ctx)) as { totalOccurrences: number; groups: Array<{ message: string }> };
    expect(errors.totalOccurrences).toBe(42);
    expect(errors.groups[0]!.message).not.toContain("user@example.com");
    expect(prisma.errorOccurrence.count.mock.calls[0]![0]).toMatchObject({ where: { error_group: { project_id: "p1" } } });

    const anomalies = (await tools.listAnomalies!.execute({ windowMinutes: 1440 }, ctx)) as { anomalies: Array<Record<string, unknown>> };
    expect(anomalies.anomalies[0]).toMatchObject({ kind: "LATENCY", device: { name: "core-sw-01" }, value: 250.12, baselineMean: 10.46, z: 8.77 });
    expect(prisma.anomaly.findMany.mock.calls[0]![0]).toMatchObject({ where: { project_id: "p1" } });
  });
});
