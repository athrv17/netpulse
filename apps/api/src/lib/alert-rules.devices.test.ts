import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createAlertRule,
  evaluateAlertRulesForProject,
  parseStoredConditions,
  PROJECT_EMAIL_DESTINATION_ID,
  ruleNeedsScheduledEvaluation,
  SCHEDULED_CONDITION_TYPES,
} from "./alert-rules.js";

const fireProjectAlert = vi.fn(async (..._args: unknown[]) => true);
vi.mock("./alert-dispatch.js", () => ({
  fireProjectAlert: (...args: unknown[]) => fireProjectAlert(...args),
}));

/** Tagged-template $queryRaw receives the TemplateStringsArray as its first argument. */
function sqlOf(queryRaw: { mock: { calls: unknown[][] } }): string {
  return (queryRaw.mock.calls[0]![0] as string[]).join("?");
}
vi.mock("./plan-enforcement.js", () => ({
  loadPlanContextForProject: vi.fn(),
  getMonthlyIngestUsed: vi.fn(),
}));

const claimAlways = () => vi.fn(async () => ({ count: 1 }));
const DEVICE_A = "11111111-1111-4111-8111-111111111111";
const DEVICE_B = "22222222-2222-4222-8222-222222222222";

function ruleRow(conditions: unknown[]) {
  return {
    id: "rule-dev",
    name: "Devices",
    enabled: true,
    conditions,
    destination_ids: [PROJECT_EMAIL_DESTINATION_ID],
    cooldown_minutes: 15,
    created_at: new Date(),
    updated_at: new Date(),
  };
}

describe("device condition schemas", () => {
  it("parses and normalizes DEVICE_UNREACHABLE / DEVICE_LATENCY with defaults", () => {
    const { conditions, skippedUnknown } = parseStoredConditions([
      { type: "DEVICE_UNREACHABLE" },
      { type: "DEVICE_UNREACHABLE", deviceIds: [DEVICE_A, DEVICE_A], consecutiveSamples: 3 },
      { type: "DEVICE_LATENCY", thresholdMs: 150, windowMinutes: 10 },
      { type: "DEVICE_LATENCY", deviceIds: [DEVICE_B], thresholdMs: 50, windowMinutes: 5, aggregate: "p95" },
      { type: "DEVICE_UNREACHABLE", consecutiveSamples: 0 },
      { type: "DEVICE_LATENCY", thresholdMs: 0, windowMinutes: 5 },
      { type: "DEVICE_LATENCY", deviceIds: ["not-a-uuid"], thresholdMs: 5, windowMinutes: 5 },
    ]);
    expect(skippedUnknown).toBe(3);
    expect(conditions).toEqual([
      { type: "DEVICE_UNREACHABLE", deviceIds: null, consecutiveSamples: 2 },
      { type: "DEVICE_UNREACHABLE", deviceIds: [DEVICE_A], consecutiveSamples: 3 },
      { type: "DEVICE_LATENCY", deviceIds: null, thresholdMs: 150, windowMinutes: 10, aggregate: "avg" },
      { type: "DEVICE_LATENCY", deviceIds: [DEVICE_B], thresholdMs: 50, windowMinutes: 5, aggregate: "p95" },
    ]);
  });

  it("marks device conditions as scheduled", () => {
    expect(SCHEDULED_CONDITION_TYPES.has("DEVICE_UNREACHABLE")).toBe(true);
    expect(SCHEDULED_CONDITION_TYPES.has("DEVICE_LATENCY")).toBe(true);
    const { conditions } = parseStoredConditions([{ type: "DEVICE_LATENCY", thresholdMs: 1, windowMinutes: 5 }]);
    expect(ruleNeedsScheduledEvaluation({ id: "r", name: "n", enabled: true, conditions, destinationIds: [], cooldownMinutes: 15, createdAt: "", updatedAt: "" })).toBe(true);
  });
});

describe("createAlertRule with device ids", () => {
  it("rejects device ids outside the project", async () => {
    const prisma = {
      project: { findFirst: async () => ({ id: "p1" }) },
      projectWebhook: { count: async () => 0 },
      device: { count: vi.fn(async () => 1) },
      $transaction: vi.fn(),
    } as never;
    const result = await createAlertRule(prisma, "p1", {
      name: "Core down",
      conditions: [{ type: "DEVICE_UNREACHABLE", deviceIds: [DEVICE_A, DEVICE_B] }],
      destinationIds: [PROJECT_EMAIL_DESTINATION_ID],
    });
    expect(result).toEqual({ ok: false, status: 400, error: "One or more devices were not found" });
    expect((prisma as { device: { count: ReturnType<typeof vi.fn> } }).device.count).toHaveBeenCalledWith({
      where: { project_id: "p1", deleted_at: null, id: { in: [DEVICE_A, DEVICE_B] } },
    });
  });
});

describe("DEVICE_UNREACHABLE evaluation", () => {
  beforeEach(() => {
    fireProjectAlert.mockClear();
    fireProjectAlert.mockResolvedValue(true);
  });

  function prismaWithSamples(samplesByDevice: Record<string, boolean[]>) {
    const devices = Object.keys(samplesByDevice).map((id, i) => ({ id, name: `dev-${i + 1}` }));
    return {
      alertRule: { findMany: async () => [ruleRow([{ type: "DEVICE_UNREACHABLE", consecutiveSamples: 2 }])], updateMany: claimAlways() },
      device: { findMany: vi.fn(async () => devices) },
      deviceSample: {
        findMany: vi.fn(async ({ where, take }: { where: { device_id: string }; take: number }) =>
          samplesByDevice[where.device_id]!.slice(0, take).map((reachable) => ({ reachable }))
        ),
      },
    } as never;
  }

  it("fires only after N consecutive unreachable samples and links to the device", async () => {
    const prisma = prismaWithSamples({ [DEVICE_A]: [false, false, true], [DEVICE_B]: [false, true] });
    const result = await evaluateAlertRulesForProject(prisma, "p1", "scheduled");
    expect(result.fired).toBe(1);
    expect(fireProjectAlert).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({
        body: "dev-1 unreachable for 2 consecutive polls.",
        href: `/dashboard/devices?device=${DEVICE_A}`,
      })
    );
    const findMany = (prisma as { device: { findMany: ReturnType<typeof vi.fn> } }).device.findMany;
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { project_id: "p1", deleted_at: null, enabled: true } }));
  });

  it("does not fire when a device has fewer samples than required or has recovered", async () => {
    const prisma = prismaWithSamples({ [DEVICE_A]: [false], [DEVICE_B]: [true, false, false] });
    const result = await evaluateAlertRulesForProject(prisma, "p1", "scheduled");
    expect(result.fired).toBe(0);
    expect(fireProjectAlert).not.toHaveBeenCalled();
  });
});

describe("DEVICE_LATENCY evaluation", () => {
  beforeEach(() => {
    fireProjectAlert.mockClear();
    fireProjectAlert.mockResolvedValue(true);
  });

  function prismaWithLatency(aggregate: "avg" | "p95", rows: Array<{ device_id: string; value: number | string | null }>) {
    const queryRaw = vi.fn(async () => rows);
    return {
      prisma: {
        alertRule: {
          findMany: async () => [ruleRow([{ type: "DEVICE_LATENCY", deviceIds: [DEVICE_A, DEVICE_B], thresholdMs: 100, windowMinutes: 15, aggregate }])],
          updateMany: claimAlways(),
        },
        device: { findMany: vi.fn(async () => [{ id: DEVICE_A, name: "edge" }, { id: DEVICE_B, name: "core" }]) },
        $queryRaw: queryRaw,
      } as never,
      queryRaw,
    };
  }

  it("fires on avg latency over threshold, naming the worst device first", async () => {
    const { prisma, queryRaw } = prismaWithLatency("avg", [
      { device_id: DEVICE_A, value: "120.4" },
      { device_id: DEVICE_B, value: 250 },
    ]);
    const result = await evaluateAlertRulesForProject(prisma, "p1", "scheduled");
    expect(result.fired).toBe(1);
    expect(fireProjectAlert).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({
        body: "core, edge avg latency 250 ms >= 100 ms over the last 15 minutes.",
        href: `/dashboard/devices?device=${DEVICE_B}`,
      })
    );
    expect(sqlOf(queryRaw)).toContain('avg("latency_ms")');
    expect((prisma as { device: { findMany: ReturnType<typeof vi.fn> } }).device.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { project_id: "p1", deleted_at: null, id: { in: [DEVICE_A, DEVICE_B] } } })
    );
  });

  it("uses percentile_cont for p95 and stays quiet below threshold", async () => {
    const { prisma, queryRaw } = prismaWithLatency("p95", [{ device_id: DEVICE_A, value: 99.9 }, { device_id: DEVICE_B, value: null }]);
    const result = await evaluateAlertRulesForProject(prisma, "p1", "scheduled");
    expect(result.fired).toBe(0);
    expect(sqlOf(queryRaw)).toContain("percentile_cont(0.95)");
  });
});
