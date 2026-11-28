import { beforeEach, describe, expect, it, vi } from "vitest";
import { evaluateAlertRulesForProject, parseStoredConditions, PROJECT_EMAIL_DESTINATION_ID, SCHEDULED_CONDITION_TYPES } from "./alert-rules.js";

const fireProjectAlert = vi.fn(async (..._args: unknown[]) => true);
vi.mock("./alert-dispatch.js", () => ({ fireProjectAlert: (...args: unknown[]) => fireProjectAlert(...args) }));
vi.mock("./plan-enforcement.js", () => ({ loadPlanContextForProject: vi.fn(), getMonthlyIngestUsed: vi.fn() }));

const DEV = "11111111-1111-4111-8111-111111111111";
const rule = (conditions: unknown[]) => ({
  id: "rule-anom", name: "Anomalies", enabled: true, conditions, destination_ids: [PROJECT_EMAIL_DESTINATION_ID], cooldown_minutes: 15, created_at: new Date(), updated_at: new Date(),
});

describe("ANOMALY_DETECTED condition", () => {
  beforeEach(() => { fireProjectAlert.mockClear(); fireProjectAlert.mockResolvedValue(true); });

  it("parses with defaults, dedupes kinds and rejects bad values", () => {
    const { conditions, skippedUnknown } = parseStoredConditions([
      { type: "ANOMALY_DETECTED", windowMinutes: 30 },
      { type: "ANOMALY_DETECTED", kinds: ["LATENCY", "LATENCY", "ERROR_RATE"], minZ: 4.5, windowMinutes: 60 },
      { type: "ANOMALY_DETECTED", kinds: [], windowMinutes: 30 },
      { type: "ANOMALY_DETECTED", kinds: ["CPU"], windowMinutes: 30 },
      { type: "ANOMALY_DETECTED", minZ: 0.5, windowMinutes: 30 },
    ]);
    expect(skippedUnknown).toBe(3);
    expect(conditions).toEqual([
      { type: "ANOMALY_DETECTED", kinds: null, minZ: 3, windowMinutes: 30 },
      { type: "ANOMALY_DETECTED", kinds: ["LATENCY", "ERROR_RATE"], minZ: 4.5, windowMinutes: 60 },
    ]);
    expect(SCHEDULED_CONDITION_TYPES.has("ANOMALY_DETECTED")).toBe(true);
  });

  it("fires with the worst anomaly in the summary and links to the anomalies page", async () => {
    const findMany = vi.fn(async () => [
      { kind: "LATENCY", z: 9.14, value: 412.4, mean: 11.2, device: { id: DEV, name: "core-sw-01" } },
      { kind: "ERROR_RATE", z: 4, value: 90, mean: 2, device: null },
    ]);
    const prisma = {
      alertRule: { findMany: async () => [rule([{ type: "ANOMALY_DETECTED", kinds: ["LATENCY", "ERROR_RATE"], minZ: 3, windowMinutes: 30 }])], updateMany: vi.fn(async () => ({ count: 1 })) },
      anomaly: { findMany },
    } as never;
    const result = await evaluateAlertRulesForProject(prisma, "p1", "scheduled");
    expect(result.fired).toBe(1);
    expect(findMany.mock.calls[0]![0]).toMatchObject({ where: { project_id: "p1", z: { gte: 3 }, kind: { in: ["LATENCY", "ERROR_RATE"] } } });
    const call = fireProjectAlert.mock.calls[0]!;
    const payload = JSON.stringify(call);
    expect(payload).toContain("core-sw-01 latency anomaly z=9.1 (412.4 vs baseline 11.2)");
    expect(payload).toContain("(+1 more)");
    expect(payload).toContain("/dashboard/anomalies");
  });

  it("does not fire without matching rows", async () => {
    const prisma = {
      alertRule: { findMany: async () => [rule([{ type: "ANOMALY_DETECTED", windowMinutes: 30 }])], updateMany: vi.fn(async () => ({ count: 1 })) },
      anomaly: { findMany: vi.fn(async () => []) },
    } as never;
    const result = await evaluateAlertRulesForProject(prisma, "p1", "scheduled");
    expect(result.fired).toBe(0);
    expect(fireProjectAlert).not.toHaveBeenCalled();
  });
});
