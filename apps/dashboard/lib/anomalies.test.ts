import { describe, expect, it } from "vitest";
import { anomalyCountsByDevice, anomalySeverity, formatAnomalyValue, splitSummarySections, type AnomalyRow } from "./anomalies";

const row = (over: Partial<AnomalyRow>): AnomalyRow => ({
  id: "a", kind: "LATENCY", ts: "2026-11-28T11:30:00.000Z", device: { id: "d1", name: "core" }, value: 400, mean: 10, stddev: 1, z: 9, summary: null, created_at: "2026-11-28T11:35:00.000Z", ...over,
});

describe("anomaly helpers", () => {
  it("formats values with units and rounds sensibly", () => {
    expect(formatAnomalyValue("LATENCY", 412.44)).toBe("412 ms");
    expect(formatAnomalyValue("PACKET_LOSS", 12.345)).toBe("12.3 %");
    expect(formatAnomalyValue("ERROR_RATE", 90)).toBe("90 errors");
  });

  it("buckets severity by z", () => {
    expect(anomalySeverity(3.2)).toBe("notable");
    expect(anomalySeverity(4)).toBe("high");
    expect(anomalySeverity(99)).toBe("severe");
  });

  it("counts anomalies per device and skips project-level rows", () => {
    expect(anomalyCountsByDevice([row({}), row({ id: "b" }), row({ id: "c", device: { id: "d2", name: "ap" } }), row({ id: "d", device: null, kind: "ERROR_RATE" })])).toEqual({ d1: 2, d2: 1 });
  });

  it("splits a model summary into titled sections, tolerating markdown headings and bold", () => {
    const text = "**Impact**: core-sw-01 unreachable.\n\n## Timeline\n11:30 latency spike\n11:35 alert fired\n\nLikely cause: upstream link flap.\nNext steps:\n- check uplink";
    expect(splitSummarySections(text)).toEqual([
      { title: "Impact", body: "core-sw-01 unreachable." },
      { title: "Timeline", body: "11:30 latency spike\n11:35 alert fired" },
      { title: "Likely cause", body: "upstream link flap." },
      { title: "Next steps", body: "- check uplink" },
    ]);
  });

  it("drops a model-added heading before the first section", () => {
    expect(splitSummarySections("### Incident Summary\n\nImpact: slow.\nNext steps: fix.")).toEqual([
      { title: "Impact", body: "slow." },
      { title: "Next steps", body: "fix." },
    ]);
  });

  it("falls back to one untitled block", () => {
    expect(splitSummarySections("Nothing to summarise.")).toEqual([{ title: null, body: "Nothing to summarise." }]);
    expect(splitSummarySections("   ")).toEqual([]);
  });
});
