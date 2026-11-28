/**
 * Tools the assistant may call (Phase 5). Every tool is bound to the authenticated project at
 * construction time: the model never supplies a project id, and device ids are checked to belong to
 * that project before any query. Windows are clamped to 7 days and result sets to 200 rows. Free-text
 * fields that could carry user data (error messages, device error strings) pass through the PII scrubber.
 */
import { tool, type ToolSet } from "ai";
import type { PrismaClient } from "@prisma/client";
import { z } from "zod";
import { scrubPiiText } from "./pii-scrub.js";
import { deviceUptimePercent, queryDeviceSamples } from "./device-samples.js";

export const AI_TOOL_MAX_WINDOW_MINUTES = 7 * 24 * 60;
export const AI_TOOL_MIN_WINDOW_MINUTES = 5;
export const AI_TOOL_MAX_ROWS = 200;
export const AI_TOOL_DEFAULT_WINDOW_MINUTES = 60;

export type AiToolsPrisma = Pick<PrismaClient, "device" | "deviceSample" | "$queryRaw" | "alertEvent" | "errorGroup" | "errorOccurrence" | "anomaly">;

export function clampWindowMinutes(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return AI_TOOL_DEFAULT_WINDOW_MINUTES;
  return Math.min(AI_TOOL_MAX_WINDOW_MINUTES, Math.max(AI_TOOL_MIN_WINDOW_MINUTES, Math.round(raw)));
}

export function clampRows(raw: number | undefined, fallback = 50): number {
  if (raw === undefined || !Number.isFinite(raw)) return fallback;
  return Math.min(AI_TOOL_MAX_ROWS, Math.max(1, Math.round(raw)));
}

const windowSchema = z
  .number()
  .optional()
  .describe(`Look-back window in minutes (${AI_TOOL_MIN_WINDOW_MINUTES}-${AI_TOOL_MAX_WINDOW_MINUTES}); default ${AI_TOOL_DEFAULT_WINDOW_MINUTES}.`);
const deviceIdSchema = z.string().uuid().describe("Device id from listDevices.");

function since(windowMinutes: number, now: Date): Date {
  return new Date(now.getTime() - windowMinutes * 60_000);
}

function scrub(text: string | null | undefined): string | null {
  if (text === null || text === undefined) return null;
  return scrubPiiText(text);
}

export function buildAiTools(prisma: AiToolsPrisma, projectId: string, now: () => Date = () => new Date()): ToolSet {
  async function ownDevice(deviceId: string) {
    const device = await prisma.device.findFirst({
      where: { id: deviceId, project_id: projectId, deleted_at: null },
      select: { id: true, name: true, host: true, type: true, enabled: true },
    });
    return device;
  }

  return {
    listDevices: tool({
      description:
        "List the monitored network devices in this project with their current status: reachable, last latency in ms, last error and last sample time. Call this first to resolve device names to ids.",
      inputSchema: z.object({
        onlyDown: z.boolean().optional().describe("Only devices whose last poll was unreachable."),
      }),
      execute: async ({ onlyDown }) => {
        const rows = await prisma.device.findMany({
          where: { project_id: projectId, deleted_at: null, ...(onlyDown ? { last_reachable: false } : {}) },
          orderBy: [{ name: "asc" }],
          take: AI_TOOL_MAX_ROWS,
          select: {
            id: true, name: true, host: true, type: true, enabled: true,
            last_sample_at: true, last_reachable: true, last_latency_ms: true, last_error: true,
          },
        });
        return {
          count: rows.length,
          devices: rows.map((d) => ({
            id: d.id,
            name: d.name,
            host: d.host,
            type: d.type,
            enabled: d.enabled,
            status: !d.enabled ? "disabled" : d.last_reachable === null ? "pending" : d.last_reachable ? "up" : "down",
            lastSampleAt: d.last_sample_at?.toISOString() ?? null,
            lastLatencyMs: d.last_latency_ms,
            lastError: scrub(d.last_error),
          })),
        };
      },
    }),

    getDeviceSamples: tool({
      description:
        "Time series for one device: reachability, average latency (ms) and packet loss (%) per bucket over the window. Use to see when a device went down or got slow.",
      inputSchema: z.object({
        deviceId: deviceIdSchema,
        windowMinutes: windowSchema,
        bucketMinutes: z.number().optional().describe("Bucket width in minutes (default: window / 24, minimum 1)."),
      }),
      execute: async ({ deviceId, windowMinutes, bucketMinutes }) => {
        const device = await ownDevice(deviceId);
        if (!device) return { error: "Unknown device in this project" };
        const window = clampWindowMinutes(windowMinutes);
        const at = now();
        const bucket = Math.max(1, Math.round(bucketMinutes ?? Math.max(1, window / 24)));
        const points = await queryDeviceSamples(prisma, device.id, { from: since(window, at), to: at, bucketSeconds: bucket * 60, now: at });
        if ("error" in points) return { error: points.error };
        const trimmed = points.slice(-AI_TOOL_MAX_ROWS);
        return {
          device: { id: device.id, name: device.name, host: device.host },
          windowMinutes: window,
          bucketMinutes: bucket,
          points: trimmed.map((p) => ({
            ts: p.ts,
            reachable: p.reachable,
            latencyMs: p.latency_ms === null ? null : Math.round(p.latency_ms * 100) / 100,
            packetLossPct: p.packet_loss_pct,
            samples: p.samples,
          })),
        };
      },
    }),

    getDeviceUptime: tool({
      description: "Uptime percentage of one device over the window (share of polls that were reachable).",
      inputSchema: z.object({ deviceId: deviceIdSchema, windowMinutes: windowSchema }),
      execute: async ({ deviceId, windowMinutes }) => {
        const device = await ownDevice(deviceId);
        if (!device) return { error: "Unknown device in this project" };
        const window = clampWindowMinutes(windowMinutes);
        const uptime = await deviceUptimePercent(prisma, device.id, window, now());
        return { device: { id: device.id, name: device.name }, windowMinutes: window, uptimePercent: uptime };
      },
    }),

    listRecentAlerts: tool({
      description: "Alerts fired in this project during the window (title, body, when).",
      inputSchema: z.object({ windowMinutes: windowSchema, limit: z.number().optional() }),
      execute: async ({ windowMinutes, limit }) => {
        const window = clampWindowMinutes(windowMinutes);
        const rows = await prisma.alertEvent.findMany({
          where: { project_id: projectId, fired_at: { gte: since(window, now()) } },
          orderBy: { fired_at: "desc" },
          take: clampRows(limit),
          select: { id: true, rule: true, title: true, body: true, fired_at: true, href: true },
        });
        return {
          windowMinutes: window,
          count: rows.length,
          alerts: rows.map((a) => ({ id: a.id, rule: a.rule, title: scrub(a.title), body: scrub(a.body), firedAt: a.fired_at.toISOString(), href: a.href })),
        };
      },
    }),

    getErrorSummary: tool({
      description: "Application error telemetry for the window: total occurrences and the most frequent error groups.",
      inputSchema: z.object({ windowMinutes: windowSchema, limit: z.number().optional() }),
      execute: async ({ windowMinutes, limit }) => {
        const window = clampWindowMinutes(windowMinutes);
        const from = since(window, now());
        const total = await prisma.errorOccurrence.count({ where: { created_at: { gte: from }, error_group: { project_id: projectId } } });
        const groups = await prisma.errorGroup.findMany({
          where: { project_id: projectId, last_seen: { gte: from } },
          orderBy: { last_seen: "desc" },
          take: clampRows(limit, 10),
          select: { id: true, message: true, app: true, environment: true, occurrences: true, first_seen: true, last_seen: true, resolved_at: true },
        });
        return {
          windowMinutes: window,
          totalOccurrences: total,
          groups: groups.map((g) => ({
            id: g.id,
            message: scrub(g.message),
            app: g.app,
            environment: g.environment,
            occurrencesAllTime: g.occurrences,
            firstSeen: g.first_seen.toISOString(),
            lastSeen: g.last_seen.toISOString(),
            resolved: g.resolved_at !== null,
          })),
        };
      },
    }),

    listAnomalies: tool({
      description:
        "Statistical anomalies detected in the window: latency or packet-loss spikes per device, or project error-rate spikes, each with the z-score against its 24-hour baseline.",
      inputSchema: z.object({ windowMinutes: windowSchema, limit: z.number().optional() }),
      execute: async ({ windowMinutes, limit }) => {
        const window = clampWindowMinutes(windowMinutes);
        const rows = await prisma.anomaly.findMany({
          where: { project_id: projectId, ts: { gte: since(window, now()) } },
          orderBy: [{ ts: "desc" }, { z: "desc" }],
          take: clampRows(limit),
          select: { id: true, kind: true, ts: true, value: true, mean: true, stddev: true, z: true, device: { select: { id: true, name: true } } },
        });
        return {
          windowMinutes: window,
          count: rows.length,
          anomalies: rows.map((a) => ({
            id: a.id,
            kind: a.kind,
            bucketStart: a.ts.toISOString(),
            device: a.device ? { id: a.device.id, name: a.device.name } : null,
            value: round(a.value),
            baselineMean: round(a.mean),
            baselineStddev: round(a.stddev),
            z: round(a.z),
          })),
        };
      },
    }),
  };
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

export const AI_TOOL_NAMES = ["listDevices", "getDeviceSamples", "getDeviceUptime", "listRecentAlerts", "getErrorSummary", "listAnomalies"] as const;
