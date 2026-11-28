/**
 * Pure z-score anomaly detection over an ordered time series (Phase 5).
 *
 * Each point is compared with the `window` points before it: a point is anomalous when it sits
 * more than `threshold` standard deviations from that trailing mean. No I/O here so the math is
 * trivially testable; `anomaly-scan.ts` feeds it bucketed latency / packet-loss / error-rate series.
 */

export type SeriesPoint = { ts: Date; value: number };

export type AnomalyPoint = {
  ts: Date;
  value: number;
  /** Mean of the trailing window the point was compared with. */
  mean: number;
  /** Population standard deviation of that window. */
  stddev: number;
  /** Signed z-score; capped at ±MAX_Z when the baseline is flat. */
  z: number;
};

export type DetectOptions = {
  /** Trailing points used as the baseline (default 48 = 24 h of 30-minute buckets). */
  window?: number;
  /** |z| at or above this is an anomaly (default 3). */
  threshold?: number;
  /** Fewer baseline points than this: never flag (default 12). */
  minSamples?: number;
};

export const DEFAULT_ANOMALY_WINDOW = 48;
export const DEFAULT_ANOMALY_THRESHOLD = 3;
export const DEFAULT_ANOMALY_MIN_SAMPLES = 12;
/** A spike against a perfectly flat baseline would be z = ∞; report this instead. */
export const MAX_Z = 99;
/** Relative noise floor so a near-flat baseline (e.g. 2.0, 2.0, 2.1) does not turn tiny wobbles into anomalies. */
const MIN_RELATIVE_STDDEV = 0.02;

export function mean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

export function stddev(values: readonly number[], avg = mean(values)): number {
  if (values.length === 0) return 0;
  let sq = 0;
  for (const v of values) sq += (v - avg) * (v - avg);
  return Math.sqrt(sq / values.length);
}

/**
 * z-score of `current` against `baseline`. A flat baseline yields ±MAX_Z for any deviation and 0
 * for an identical value, so callers never see Infinity/NaN.
 */
export function zScore(baseline: readonly number[], current: number): number {
  if (baseline.length === 0) return 0;
  const avg = mean(baseline);
  const sd = Math.max(stddev(baseline, avg), Math.abs(avg) * MIN_RELATIVE_STDDEV);
  const diff = current - avg;
  if (sd === 0) return diff === 0 ? 0 : Math.sign(diff) * MAX_Z;
  return Math.max(-MAX_Z, Math.min(MAX_Z, diff / sd));
}

export function detectAnomalies(series: readonly SeriesPoint[], options: DetectOptions = {}): AnomalyPoint[] {
  const window = options.window ?? DEFAULT_ANOMALY_WINDOW;
  const threshold = options.threshold ?? DEFAULT_ANOMALY_THRESHOLD;
  const minSamples = options.minSamples ?? DEFAULT_ANOMALY_MIN_SAMPLES;
  const sorted = [...series]
    .filter((p) => Number.isFinite(p.value) && !Number.isNaN(p.ts.getTime()))
    .sort((a, b) => a.ts.getTime() - b.ts.getTime());
  const out: AnomalyPoint[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const start = Math.max(0, i - window);
    if (i - start < minSamples) continue;
    const baseline = sorted.slice(start, i).map((p) => p.value);
    const point = sorted[i]!;
    const z = zScore(baseline, point.value);
    if (Math.abs(z) < threshold) continue;
    const avg = mean(baseline);
    out.push({ ts: point.ts, value: point.value, mean: avg, stddev: stddev(baseline, avg), z });
  }
  return out;
}
