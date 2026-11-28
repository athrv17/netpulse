import { hostname } from "node:os";
import { Prisma, type PrismaClient } from "@prisma/client";
import { insertDeviceSamples, type DeviceSampleInput } from "./device-samples.js";
import type { RedisLike } from "./redis.js";
import { decodeStreamSample, resolveSampleStream } from "./sample-sink.js";

/**
 * Consumer-group worker that drains the sample stream into Postgres in batches. Several writers
 * share the group, so throughput scales horizontally; `DeviceSample` is unique on
 * `(device_id, ts)` so a redelivered entry after a crash is a no-op.
 */
export const SAMPLE_WRITER_GROUP = "writers";
export const SAMPLE_WRITER_JOB = "sample-writer";

export type SampleWriterConfig = {
  stream: string;
  group: string;
  consumer: string;
  batch: number;
  blockMs: number;
  /** Pending entries idle longer than this are reclaimed from dead consumers. */
  claimIdleMs: number;
};

function intEnv(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number): number {
  const n = Number(env[key]);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export function resolveSampleWriterConfig(env: NodeJS.ProcessEnv = process.env): SampleWriterConfig {
  return {
    stream: resolveSampleStream(env),
    group: env.NETPULSE_WRITER_GROUP?.trim() || SAMPLE_WRITER_GROUP,
    consumer: env.NETPULSE_WRITER_CONSUMER?.trim() || `${hostname()}-${process.pid}`,
    batch: intEnv(env, "NETPULSE_WRITER_BATCH", 500, 1, 10_000),
    blockMs: intEnv(env, "NETPULSE_WRITER_BLOCK_MS", 1000, 10, 60_000),
    claimIdleMs: intEnv(env, "NETPULSE_WRITER_CLAIM_IDLE_MS", 60_000, 1000, 3_600_000),
  };
}

type StreamEntry = [id: string, fields: string[]];
type ReadGroupReply = Array<[stream: string, entries: StreamEntry[]]> | null;

export type WriterRedis = Pick<RedisLike, "xgroup" | "xreadgroup" | "xack" | "xpending" | "xclaim">;
export type WriterDb = Pick<PrismaClient, "deviceSample" | "device" | "$transaction">;

export async function ensureConsumerGroup(redis: Pick<RedisLike, "xgroup">, config: Pick<SampleWriterConfig, "stream" | "group">): Promise<void> {
  try {
    await redis.xgroup("CREATE", config.stream, config.group, "$", "MKSTREAM");
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes("BUSYGROUP")) throw error;
  }
}

export function fieldValue(fields: string[], name: string): string | undefined {
  for (let i = 0; i + 1 < fields.length; i += 2) if (fields[i] === name) return fields[i + 1];
  return undefined;
}

export function decodeEntries(entries: StreamEntry[]): { rows: DeviceSampleInput[]; ids: string[]; malformed: number } {
  const rows: DeviceSampleInput[] = [];
  const ids: string[] = [];
  let malformed = 0;
  for (const [id, fields] of entries) {
    ids.push(id);
    const payload = fieldValue(fields, "payload");
    const row = payload ? decodeStreamSample(payload) : null;
    if (row) rows.push(row);
    else malformed += 1;
  }
  return { rows, ids, malformed };
}

/** Insert, dropping rows whose device vanished (hard-deleted twin) instead of failing the batch. */
export async function insertBatch(prisma: WriterDb, rows: DeviceSampleInput[]): Promise<number> {
  if (rows.length === 0) return 0;
  try {
    return await insertDeviceSamples(prisma, rows);
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2003") throw error;
    const ids = [...new Set(rows.map((r) => r.deviceId))];
    const existing = new Set((await prisma.device.findMany({ where: { id: { in: ids } }, select: { id: true } })).map((d) => d.id));
    const kept = rows.filter((r) => existing.has(r.deviceId));
    return kept.length ? insertDeviceSamples(prisma, kept) : 0;
  }
}

export type WriterBatchResult = { read: number; inserted: number; malformed: number; acked: number; lagMs: number | null; ms: number };

function entryTimeMs(id: string): number | null {
  const ms = Number(id.split("-")[0]);
  return Number.isFinite(ms) ? ms : null;
}

/** One blocking read + batched insert + ACK. Returns null when the read timed out with nothing to do. */
export async function processNextBatch(redis: WriterRedis, prisma: WriterDb, config: SampleWriterConfig, now = () => Date.now()): Promise<WriterBatchResult | null> {
  const reply = (await redis.xreadgroup("GROUP", config.group, config.consumer, "COUNT", config.batch, "BLOCK", config.blockMs, "STREAMS", config.stream, ">")) as ReadGroupReply;
  const entries = reply?.[0]?.[1] ?? [];
  if (entries.length === 0) return null;
  return writeEntries(redis, prisma, config, entries, now);
}

async function writeEntries(redis: WriterRedis, prisma: WriterDb, config: SampleWriterConfig, entries: StreamEntry[], now: () => number): Promise<WriterBatchResult> {
  const started = now();
  const { rows, ids, malformed } = decodeEntries(entries);
  const inserted = await insertBatch(prisma, rows);
  // ACK only after the insert committed, so a crash in between redelivers (idempotently).
  const acked = ids.length ? await redis.xack(config.stream, config.group, ...ids) : 0;
  const oldest = entryTimeMs(entries[0]![0]);
  return { read: entries.length, inserted, malformed, acked: Number(acked), lagMs: oldest === null ? null : Math.max(0, started - oldest), ms: now() - started };
}

/**
 * Crash recovery (Redis 5 compatible, no XAUTOCLAIM): take over entries another consumer read but
 * never ACKed, once they have been idle long enough, and write them like a normal batch.
 */
export async function reclaimStale(redis: WriterRedis, prisma: WriterDb, config: SampleWriterConfig, now = () => Date.now()): Promise<WriterBatchResult | null> {
  const pending = (await redis.xpending(config.stream, config.group, "-", "+", config.batch)) as Array<[id: string, consumer: string, idleMs: number, deliveries: number]>;
  const stale = pending.filter((p) => Number(p[2]) >= config.claimIdleMs && p[1] !== config.consumer).map((p) => p[0]);
  if (stale.length === 0) return null;
  const claimed = (await redis.xclaim(config.stream, config.group, config.consumer, config.claimIdleMs, ...stale)) as StreamEntry[];
  if (claimed.length === 0) return null;
  return writeEntries(redis, prisma, config, claimed, now);
}

export async function writeWriterHeartbeat(prisma: Pick<PrismaClient, "scheduledJobHeartbeat">, now = new Date()): Promise<void> {
  await prisma.scheduledJobHeartbeat.upsert({
    where: { job: SAMPLE_WRITER_JOB },
    create: { job: SAMPLE_WRITER_JOB, last_ok_at: now },
    update: { last_ok_at: now },
  });
}
