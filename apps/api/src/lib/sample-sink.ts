import type { PrismaClient } from "@prisma/client";
import { insertDeviceSamples, type DeviceSampleInput } from "./device-samples.js";
import { getRedis, isRedisConfigured, type RedisLike } from "./redis.js";

/**
 * Where accepted samples go. `postgres` writes synchronously (Phase 2); `redis` appends to a
 * Redis Stream and returns at once, and `run-sample-writer` drains the stream in batches.
 */
export interface SampleSink {
  readonly kind: "postgres" | "redis";
  store(prisma: Pick<PrismaClient, "deviceSample" | "device" | "$transaction">, rows: DeviceSampleInput[], now?: Date): Promise<number>;
}

export const DEFAULT_SAMPLE_STREAM = "netpulse:samples";
export const DEFAULT_SAMPLE_STREAM_MAXLEN = 1_000_000;

export function resolveSampleSinkKind(env: NodeJS.ProcessEnv = process.env): "postgres" | "redis" {
  const raw = env.NETPULSE_SAMPLE_SINK?.trim();
  if (raw === "redis") return "redis";
  return "postgres";
}

export function resolveSampleStream(env: NodeJS.ProcessEnv = process.env): string {
  return env.NETPULSE_SAMPLE_STREAM?.trim() || DEFAULT_SAMPLE_STREAM;
}

export function resolveSampleStreamMaxLen(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.NETPULSE_SAMPLE_STREAM_MAXLEN);
  return Number.isFinite(n) && n >= 1000 ? Math.trunc(n) : DEFAULT_SAMPLE_STREAM_MAXLEN;
}

export class PostgresSampleSink implements SampleSink {
  readonly kind = "postgres" as const;
  store(prisma: Pick<PrismaClient, "deviceSample" | "device" | "$transaction">, rows: DeviceSampleInput[], now = new Date()): Promise<number> {
    return insertDeviceSamples(prisma, rows, now);
  }
}

/** Stream entry payload; `ts` is always materialised so the writer never re-stamps late batches. */
export type StreamSamplePayload = Omit<DeviceSampleInput, "ts"> & { ts: string };

export function encodeStreamSample(row: DeviceSampleInput, now: Date): string {
  return JSON.stringify({ ...row, ts: (row.ts ?? now).toISOString() } satisfies StreamSamplePayload);
}

export function decodeStreamSample(payload: string): DeviceSampleInput | null {
  let parsed: StreamSamplePayload;
  try {
    parsed = JSON.parse(payload) as StreamSamplePayload;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed.deviceId !== "string" || typeof parsed.reachable !== "boolean" || typeof parsed.ts !== "string") return null;
  const ts = new Date(parsed.ts);
  if (Number.isNaN(ts.getTime())) return null;
  return { ...parsed, ts };
}

export class RedisStreamSampleSink implements SampleSink {
  readonly kind = "redis" as const;
  constructor(
    private readonly redis: Pick<RedisLike, "xadd">,
    private readonly stream = resolveSampleStream(),
    private readonly maxLen = resolveSampleStreamMaxLen()
  ) {}

  async store(_prisma: unknown, rows: DeviceSampleInput[], now = new Date()): Promise<number> {
    if (rows.length === 0) return 0;
    // One XADD per sample keeps entries small and lets the writer ACK partial batches.
    await Promise.all(rows.map((row) => this.redis.xadd(this.stream, "MAXLEN", "~", this.maxLen, "*", "payload", encodeStreamSample(row, now))));
    return rows.length;
  }
}

let sink: SampleSink | null = null;

export function resolveSampleSink(env: NodeJS.ProcessEnv = process.env): SampleSink {
  if (resolveSampleSinkKind(env) === "redis") {
    if (!isRedisConfigured(env)) throw new Error("NETPULSE_SAMPLE_SINK=redis requires REDIS_URL");
    return new RedisStreamSampleSink(getRedis(), resolveSampleStream(env), resolveSampleStreamMaxLen(env));
  }
  return new PostgresSampleSink();
}

export function getSampleSink(): SampleSink {
  if (!sink) sink = resolveSampleSink();
  return sink;
}

export function setSampleSink(next: SampleSink | null): void {
  sink = next;
}

/** Entry point used by the poller and the agent-ingest route. */
export function storeDeviceSamples(prisma: Pick<PrismaClient, "deviceSample" | "device" | "$transaction">, rows: DeviceSampleInput[], now = new Date()): Promise<number> {
  return getSampleSink().store(prisma, rows, now);
}
