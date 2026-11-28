import { describe, expect, it } from "vitest";
import { detectAnomalies, MAX_Z, mean, stddev, zScore } from "./anomaly-detection.js";

const T0 = Date.UTC(2026, 10, 28, 0, 0, 0);
const series = (values: number[]) => values.map((value, i) => ({ ts: new Date(T0 + i * 30 * 60_000), value }));

describe("anomaly math", () => {
  it("mean and population stddev", () => {
    expect(mean([2, 4, 4, 4, 5, 5, 7, 9])).toBe(5);
    expect(stddev([2, 4, 4, 4, 5, 5, 7, 9])).toBe(2);
    expect(mean([])).toBe(0);
    expect(stddev([])).toBe(0);
  });

  it("z-score is finite against a flat baseline and zero for an identical value", () => {
    expect(zScore([5, 5, 5, 5], 5)).toBe(0);
    expect(zScore([5, 5, 5, 5], 50)).toBe(MAX_Z);
    // Flat non-zero baseline: the 2% relative floor (0.1) applies, so a drop to 0 is -5 / 0.1 = -50.
    expect(zScore([5, 5, 5, 5], 0)).toBe(-50);
    // Flat zero baseline has no floor: any deviation is the cap.
    expect(zScore([0, 0, 0, 0], 1)).toBe(MAX_Z);
    expect(zScore([0, 0, 0, 0], -1)).toBe(-MAX_Z);
    expect(zScore([], 10)).toBe(0);
  });

  it("z-score uses a relative noise floor so tiny wobbles on a near-flat baseline do not explode", () => {
    // baseline ~100 with 0.1 noise; +1 is 1% of the mean, below the 2% floor, so |z| stays small.
    const z = zScore([100, 100.1, 99.9, 100, 100.1, 99.9], 101);
    expect(Math.abs(z)).toBeLessThan(1);
  });
});

describe("detectAnomalies", () => {
  it("flat series yields nothing", () => {
    expect(detectAnomalies(series(Array.from({ length: 60 }, () => 20)), { window: 48, threshold: 3, minSamples: 12 })).toEqual([]);
  });

  it("a single spike after a steady baseline is flagged with z > 3 and the right baseline", () => {
    const values = Array.from({ length: 48 }, (_, i) => 20 + (i % 2 === 0 ? 1 : -1));
    values.push(400);
    const out = detectAnomalies(series(values), { window: 48, threshold: 3, minSamples: 12 });
    expect(out).toHaveLength(1);
    expect(out[0]!.value).toBe(400);
    expect(out[0]!.ts.getTime()).toBe(T0 + 48 * 30 * 60_000);
    expect(out[0]!.mean).toBe(20);
    expect(out[0]!.stddev).toBe(1);
    expect(out[0]!.z).toBeGreaterThan(3);
  });

  it("too few baseline samples never flags", () => {
    const values = Array.from({ length: 11 }, () => 20);
    values.push(400);
    expect(detectAnomalies(series(values), { window: 48, threshold: 3, minSamples: 12 })).toEqual([]);
  });

  it("uses only the trailing window and ignores unsorted / non-finite input", () => {
    const early = Array.from({ length: 20 }, () => 1000);
    const late = Array.from({ length: 48 }, () => 20);
    late.push(60);
    const points = series([...early, ...late]).reverse();
    points.push({ ts: new Date(T0 + 1), value: Number.NaN });
    const out = detectAnomalies(points, { window: 48, threshold: 3, minSamples: 12 });
    // The 60 is only a spike because the 1000s have left the 48-point window; the first 20s after the
    // 1000s are reported as drops (negative z), which the scan filters out by direction.
    expect(out.filter((a) => a.z > 0).map((a) => a.value)).toEqual([60]);
    expect(out.filter((a) => a.z < 0).every((a) => a.value === 20)).toBe(true);
  });

  it("flags drops too (negative z) so callers can filter direction", () => {
    const values = Array.from({ length: 30 }, (_, i) => 50 + (i % 3));
    values.push(0);
    const out = detectAnomalies(series(values), { window: 48, threshold: 3, minSamples: 12 });
    expect(out).toHaveLength(1);
    expect(out[0]!.z).toBeLessThan(-3);
  });
});
