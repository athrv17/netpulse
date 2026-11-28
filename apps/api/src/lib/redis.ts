import { Redis } from "ioredis";

/**
 * Shared Redis handles. Commands run on one connection; pub/sub and blocking reads need their own
 * (`createRedisClient`). Everything Redis-backed is opt-in through `REDIS_URL`.
 */
export function resolveRedisUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.REDIS_URL?.trim();
  return raw ? raw : null;
}

export function isRedisConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return resolveRedisUrl(env) !== null;
}

export function createRedisClient(url = resolveRedisUrl()): Redis {
  if (!url) throw new Error("REDIS_URL is not set");
  return new Redis(url, {
    maxRetriesPerRequest: 3,
    enableReadyCheck: true,
    lazyConnect: false,
    // Keep retrying forever with a capped delay; workers should ride out a Redis restart.
    retryStrategy: (times: number) => Math.min(times * 200, 5_000),
  });
}

let shared: Redis | null = null;

export function getRedis(): Redis {
  if (!shared) shared = createRedisClient();
  return shared;
}

export async function closeSharedRedis(): Promise<void> {
  if (shared) {
    const r = shared;
    shared = null;
    await r.quit().catch(() => undefined);
  }
}

export type RedisLike = Pick<Redis, "xadd" | "xgroup" | "xreadgroup" | "xack" | "xpending" | "xclaim" | "xlen" | "set" | "get" | "del" | "eval" | "ping" | "quit">;
