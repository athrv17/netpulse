/**
 * Generated incident summaries (Phase 5). Gathers what happened in a project over a window
 * (anomalies, alert events, unreachable devices), renders it as plain text with device names only,
 * and asks the model for a short NOC-style write-up. Results are cached per project + window for
 * 10 minutes so a dashboard full of "Summarise" clicks costs one model call.
 */
import type { AnomalyKind, PrismaClient } from "@prisma/client";
import { generateText, type LanguageModel } from "ai";
import { scrubPiiText } from "./pii-scrub.js";

export const INCIDENT_SUMMARY_CACHE_TTL_MS = 10 * 60_000;
export const INCIDENT_SUMMARY_MAX_WINDOW_MINUTES = 7 * 24 * 60;
export const INCIDENT_SUMMARY_DEFAULT_WINDOW_MINUTES = 60;
const MAX_ITEMS = 40;

export const INCIDENT_SYSTEM_PROMPT = [
  "You are the NOC assistant for NetPulse, a network and application monitoring product.",
  "You receive a factual digest of anomalies, alerts and unreachable devices for one project and one time window.",
  "Write an incident summary with exactly four short sections titled Impact, Timeline, Likely cause, Next steps.",
  "Use at most 200 words. Cite devices by the names given. Use only the facts in the digest; if the digest is empty or thin, say so instead of guessing.",
  "Do not invent timestamps, devices or causes that the digest does not support.",
].join(" ");

export type IncidentContext = {
  projectId: string;
  windowMinutes: number;
  from: Date;
  to: Date;
  anomalies: Array<{ kind: AnomalyKind; ts: Date; device: string | null; value: number; mean: number; z: number }>;
  alerts: Array<{ firedAt: Date; title: string; body: string }>;
  unreachable: Array<{ name: string; host: string; lastSampleAt: Date | null; lastError: string | null }>;
};

export type IncidentSummaryDb = Pick<PrismaClient, "anomaly" | "alertEvent" | "device">;

export function clampIncidentWindow(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return INCIDENT_SUMMARY_DEFAULT_WINDOW_MINUTES;
  return Math.min(INCIDENT_SUMMARY_MAX_WINDOW_MINUTES, Math.max(5, Math.round(raw)));
}

export async function buildIncidentContext(prisma: IncidentSummaryDb, projectId: string, windowMinutes: number, now: Date = new Date()): Promise<IncidentContext> {
  const from = new Date(now.getTime() - windowMinutes * 60_000);
  const [anomalies, alerts, unreachable] = await Promise.all([
    prisma.anomaly.findMany({
      where: { project_id: projectId, ts: { gte: from } },
      orderBy: [{ z: "desc" }],
      take: MAX_ITEMS,
      select: { kind: true, ts: true, value: true, mean: true, z: true, device: { select: { name: true } } },
    }),
    prisma.alertEvent.findMany({
      where: { project_id: projectId, fired_at: { gte: from } },
      orderBy: { fired_at: "asc" },
      take: MAX_ITEMS,
      select: { fired_at: true, title: true, body: true },
    }),
    prisma.device.findMany({
      where: { project_id: projectId, deleted_at: null, enabled: true, last_reachable: false },
      orderBy: { name: "asc" },
      take: MAX_ITEMS,
      select: { name: true, host: true, last_sample_at: true, last_error: true },
    }),
  ]);
  return {
    projectId,
    windowMinutes,
    from,
    to: now,
    anomalies: anomalies.map((a) => ({ kind: a.kind, ts: a.ts, device: a.device?.name ?? null, value: a.value, mean: a.mean, z: a.z })),
    alerts: alerts.map((a) => ({ firedAt: a.fired_at, title: scrubPiiText(a.title), body: scrubPiiText(a.body) })),
    unreachable: unreachable.map((d) => ({ name: d.name, host: d.host, lastSampleAt: d.last_sample_at, lastError: d.last_error ? scrubPiiText(d.last_error) : null })),
  };
}

export function incidentContextIsEmpty(ctx: IncidentContext): boolean {
  return ctx.anomalies.length === 0 && ctx.alerts.length === 0 && ctx.unreachable.length === 0;
}

function kindLabel(kind: AnomalyKind): string {
  switch (kind) {
    case "LATENCY": return "latency (ms)";
    case "PACKET_LOSS": return "packet loss (%)";
    case "ERROR_RATE": return "errors per bucket";
  }
}

const fmt = (d: Date) => d.toISOString().replace(".000Z", "Z");
const num = (n: number) => (Math.abs(n) >= 100 ? Math.round(n).toString() : (Math.round(n * 10) / 10).toString());

/** Plain-text digest handed to the model. Device names and hosts only; no credentials, no ids. */
export function renderIncidentDigest(ctx: IncidentContext): string {
  const lines: string[] = [`Window: ${fmt(ctx.from)} to ${fmt(ctx.to)} (${ctx.windowMinutes} minutes).`];
  lines.push(ctx.unreachable.length === 0 ? "Unreachable devices now: none." : "Unreachable devices now:");
  for (const d of ctx.unreachable) {
    lines.push(`- ${d.name} (${d.host})${d.lastSampleAt ? ` last polled ${fmt(d.lastSampleAt)}` : ""}${d.lastError ? `, error: ${d.lastError}` : ""}`);
  }
  lines.push(ctx.anomalies.length === 0 ? "Anomalies: none." : "Anomalies (z-score vs 24 h baseline):");
  for (const a of ctx.anomalies) {
    lines.push(`- ${fmt(a.ts)} ${a.device ?? "project"} ${kindLabel(a.kind)} ${num(a.value)} vs baseline ${num(a.mean)} (z=${num(a.z)})`);
  }
  lines.push(ctx.alerts.length === 0 ? "Alerts fired: none." : "Alerts fired:");
  for (const a of ctx.alerts) lines.push(`- ${fmt(a.firedAt)} ${a.title}: ${a.body}`);
  return lines.join("\n");
}

export type IncidentSummaryResult = {
  summary: string;
  windowMinutes: number;
  generatedAt: string;
  cached: boolean;
  /** False when nothing happened and no model call was made. */
  usedModel: boolean;
  counts: { anomalies: number; alerts: number; unreachable: number };
};

/**
 * Cache shared by every API instance behind the load balancer. With one in-memory Map per process,
 * two clicks that land on two instances both pay for a model call; `RedisIncidentSummaryCache` fixes that.
 */
export interface IncidentSummaryCache {
  get(key: string, now: Date): Promise<IncidentSummaryResult | null>;
  set(key: string, result: IncidentSummaryResult, ttlMs: number, now: Date): Promise<void>;
  clear(): Promise<void>;
}

type CacheEntry = { expiresAt: number; result: IncidentSummaryResult };

export class InMemoryIncidentSummaryCache implements IncidentSummaryCache {
  private readonly entries = new Map<string, CacheEntry>();
  async get(key: string, now: Date): Promise<IncidentSummaryResult | null> {
    const hit = this.entries.get(key);
    if (!hit) return null;
    if (hit.expiresAt <= now.getTime()) {
      this.entries.delete(key);
      return null;
    }
    return hit.result;
  }
  async set(key: string, result: IncidentSummaryResult, ttlMs: number, now: Date): Promise<void> {
    this.entries.set(key, { expiresAt: now.getTime() + ttlMs, result });
  }
  async clear(): Promise<void> {
    this.entries.clear();
  }
}

let cache: IncidentSummaryCache = new InMemoryIncidentSummaryCache();

export function setIncidentSummaryCache(next: IncidentSummaryCache): void {
  cache = next;
}

export function getIncidentSummaryCache(): IncidentSummaryCache {
  return cache;
}

/** Tests: back to an empty in-memory cache. */
export function resetIncidentSummaryCache(): void {
  cache = new InMemoryIncidentSummaryCache();
}

export async function generateIncidentSummary(
  prisma: IncidentSummaryDb,
  model: LanguageModel,
  input: { projectId: string; windowMinutes: number },
  now: Date = new Date()
): Promise<IncidentSummaryResult> {
  const windowMinutes = clampIncidentWindow(input.windowMinutes);
  const key = `${input.projectId}:${windowMinutes}`;
  const hit = await cache.get(key, now).catch(() => null);
  if (hit) return { ...hit, cached: true };

  const ctx = await buildIncidentContext(prisma, input.projectId, windowMinutes, now);
  const counts = { anomalies: ctx.anomalies.length, alerts: ctx.alerts.length, unreachable: ctx.unreachable.length };
  let result: IncidentSummaryResult;
  if (incidentContextIsEmpty(ctx)) {
    result = {
      summary: `No anomalies, alerts or unreachable devices in the last ${windowMinutes} minutes. Nothing to summarise.`,
      windowMinutes,
      generatedAt: now.toISOString(),
      cached: false,
      usedModel: false,
      counts,
    };
  } else {
    const { text } = await generateText({
      model,
      system: INCIDENT_SYSTEM_PROMPT,
      prompt: renderIncidentDigest(ctx),
      maxOutputTokens: 600,
      temperature: 0.2,
    });
    result = { summary: text.trim(), windowMinutes, generatedAt: now.toISOString(), cached: false, usedModel: true, counts };
  }
  await cache.set(key, result, INCIDENT_SUMMARY_CACHE_TTL_MS, now).catch(() => undefined);
  return result;
}
