import type { RedisLike } from "./redis.js";
import type { IncidentSummaryCache, IncidentSummaryResult } from "./incident-summary.js";

export const INCIDENT_SUMMARY_KEY_PREFIX = "netpulse:incident-summary:";

/**
 * Incident summary cache shared by every API instance: behind a load balancer a second
 * "Summarise" click usually lands on a different process, and a per-process Map would
 * pay for the model again. Redis expires the key itself (SET PX).
 */
export class RedisIncidentSummaryCache implements IncidentSummaryCache {
  constructor(private readonly redis: Pick<RedisLike, "get" | "set" | "del">, private readonly prefix = INCIDENT_SUMMARY_KEY_PREFIX) {}

  async get(key: string): Promise<IncidentSummaryResult | null> {
    const raw = await this.redis.get(this.prefix + key);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as IncidentSummaryResult;
    } catch {
      return null;
    }
  }

  async set(key: string, result: IncidentSummaryResult, ttlMs: number): Promise<void> {
    await this.redis.set(this.prefix + key, JSON.stringify(result), "PX", Math.max(1, Math.round(ttlMs)));
  }

  /** Only used by tests; production keys expire on their own. */
  async clear(): Promise<void> {
    // No SCAN on the narrow RedisLike surface; callers in tests use a fresh prefix instead.
  }
}
