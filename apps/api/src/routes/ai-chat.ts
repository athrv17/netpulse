/**
 * AI assistant routes (Phase 5), all session + project scoped like the device routes:
 *   GET  /api/ai/status            provider / model / anomaly-scan health, no secrets
 *   POST /api/ai/chat              streams a UI-message response; the model may call read-only tools
 *   POST /api/ai/incident-summary  generated Impact / Timeline / Likely cause / Next steps
 *   GET  /api/project/anomalies    recent anomaly rows with device names
 * Everything answers 503 when `NETPULSE_AI_BASE_URL` / `NETPULSE_AI_MODEL` are unset (except anomalies).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { convertToModelMessages, stepCountIs, streamText, type UIMessage } from "ai";
import { z } from "zod";
import { prisma } from "../lib/db.js";
import { requireSessionUser } from "../lib/auth-session.js";
import { resolveReadProjectIdWithSession } from "../lib/read-project-request.js";
import { AUDIT_ACTIONS, recordOrganizationAuditEvent } from "../lib/audit-log.js";
import { aiStatus, getAiModel, resolveAiConfig } from "../lib/ai-provider.js";
import { buildAiTools } from "../lib/ai-tools.js";
import { clampIncidentWindow, generateIncidentSummary } from "../lib/incident-summary.js";
import { ANOMALY_SCAN_JOB, anomalyScanIsStale, resolveAnomalyScanConfig } from "../lib/anomaly-scan.js";

export const AI_CHAT_MAX_MESSAGES = 30;
export const AI_CHAT_MAX_MESSAGE_CHARS = 4096;
export const ANOMALIES_DEFAULT_WINDOW_MINUTES = 24 * 60;
export const ANOMALIES_MAX_ROWS = 200;

const textPartSchema = z.object({ type: z.literal("text"), text: z.string() });
const messageSchema = z.object({
  id: z.string().max(128).optional(),
  role: z.enum(["user", "assistant"]),
  parts: z.array(z.object({ type: z.string() }).passthrough()).max(64),
});
export const chatBodySchema = z.object({
  id: z.string().max(128).optional(),
  messages: z.array(messageSchema).min(1).max(AI_CHAT_MAX_MESSAGES),
});

/**
 * Keep only text parts and cap their size. Tool parts replayed from the browser are dropped: the model
 * re-queries through tools instead of trusting client-supplied "tool results".
 */
export function sanitizeChatMessages(raw: z.infer<typeof chatBodySchema>["messages"]): { ok: true; messages: UIMessage[] } | { ok: false; error: string } {
  const messages: UIMessage[] = [];
  for (const [index, m] of raw.entries()) {
    const parts = m.parts.filter((p): p is z.infer<typeof textPartSchema> => textPartSchema.safeParse(p).success);
    const chars = parts.reduce((n, p) => n + p.text.length, 0);
    if (chars > AI_CHAT_MAX_MESSAGE_CHARS) return { ok: false, error: `Message ${index + 1} exceeds ${AI_CHAT_MAX_MESSAGE_CHARS} characters` };
    if (parts.length === 0) continue;
    messages.push({ id: m.id ?? `m${index}`, role: m.role, parts });
  }
  const last = messages[messages.length - 1];
  if (!last || last.role !== "user") return { ok: false, error: "Last message must be from the user" };
  return { ok: true, messages };
}

export function chatSystemPrompt(now: Date): string {
  return [
    "You are the NetPulse assistant for a network operations team.",
    "Answer questions about the monitored devices, their reachability and latency, detected anomalies, alerts and application errors of the current project.",
    "Always look facts up with the tools before answering; never guess device state. Call listDevices first when you need a device id.",
    "Be concise. Name devices by their names. Give times in UTC. If the data does not answer the question, say what is missing.",
    "Never reveal credentials, SNMP community strings or internal ids unless asked for an id explicitly.",
    `Current time: ${now.toISOString()}.`,
  ].join(" ");
}

export async function aiRoutes(app: FastifyInstance) {
  async function scope(request: FastifyRequest, reply: FastifyReply) {
    const session = await requireSessionUser(request, reply);
    if (!session) return null;
    const projectId = await resolveReadProjectIdWithSession(request, reply, session);
    if (!projectId) return null;
    reply.header("Cache-Control", "no-store");
    return { projectId, userId: session.userId };
  }

  async function audit(projectId: string, userId: string, action: (typeof AUDIT_ACTIONS)["AI_CHAT" | "AI_INCIDENT_SUMMARY"]) {
    const project = await prisma.project.findUnique({ where: { id: projectId }, select: { organization_id: true } });
    if (project) await recordOrganizationAuditEvent(prisma, project.organization_id, userId, action, `project:${projectId}`);
  }

  app.get("/ai/status", async (request, reply) => {
    const auth = await scope(request, reply);
    if (!auth) return;
    const heartbeat = await prisma.scheduledJobHeartbeat.findUnique({ where: { job: ANOMALY_SCAN_JOB } });
    return {
      ...aiStatus(),
      anomalyScan: anomalyScanIsStale(heartbeat?.last_ok_at, new Date(), resolveAnomalyScanConfig()) ? "unavailable" : "ok",
    };
  });

  app.post("/ai/chat", async (request, reply) => {
    const auth = await scope(request, reply);
    if (!auth) return;
    const config = resolveAiConfig();
    if (!config) return reply.code(503).send({ error: "AI assistant is not configured" });
    const parsed = chatBodySchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid chat body", details: parsed.error.flatten() });
    const sanitized = sanitizeChatMessages(parsed.data.messages);
    if (!sanitized.ok) return reply.code(400).send({ error: sanitized.error });

    await audit(auth.projectId, auth.userId, AUDIT_ACTIONS.AI_CHAT);
    // Stop paying for tokens the moment the browser goes away.
    const abort = new AbortController();
    request.raw.on("close", () => abort.abort());
    const result = streamText({
      model: getAiModel(config),
      system: chatSystemPrompt(new Date()),
      messages: convertToModelMessages(sanitized.messages),
      tools: buildAiTools(prisma, auth.projectId),
      stopWhen: stepCountIs(config.maxSteps),
      maxOutputTokens: config.maxOutputTokens,
      temperature: 0.2,
      abortSignal: abort.signal,
      onError: ({ error }) => {
        request.log.warn({ err: error instanceof Error ? error.message : String(error) }, "ai chat stream error");
      },
    });
    reply.hijack();
    await result.pipeUIMessageStreamToResponse(reply.raw, {
      headers: { "Cache-Control": "no-store", "X-Accel-Buffering": "no" },
      sendReasoning: false,
      onError: (error) => (error instanceof Error ? error.message : "The model request failed"),
    });
    return reply;
  });

  app.post("/ai/incident-summary", async (request, reply) => {
    const auth = await scope(request, reply);
    if (!auth) return;
    const config = resolveAiConfig();
    if (!config) return reply.code(503).send({ error: "AI assistant is not configured" });
    const body = z.object({ windowMinutes: z.number().optional() }).safeParse(request.body ?? {});
    if (!body.success) return reply.code(400).send({ error: "Invalid body" });
    const windowMinutes = clampIncidentWindow(body.data.windowMinutes);
    await audit(auth.projectId, auth.userId, AUDIT_ACTIONS.AI_INCIDENT_SUMMARY);
    try {
      return await generateIncidentSummary(prisma, getAiModel(config), { projectId: auth.projectId, windowMinutes });
    } catch (error) {
      request.log.warn({ err: error instanceof Error ? error.message : String(error) }, "incident summary failed");
      return reply.code(502).send({ error: "The model request failed" });
    }
  });

  app.get("/project/anomalies", async (request, reply) => {
    const auth = await scope(request, reply);
    if (!auth) return;
    const query = z.object({ windowMinutes: z.coerce.number().optional(), limit: z.coerce.number().optional() }).safeParse(request.query ?? {});
    if (!query.success) return reply.code(400).send({ error: "Invalid query" });
    const windowMinutes = Math.min(7 * 24 * 60, Math.max(5, Math.round(query.data.windowMinutes ?? ANOMALIES_DEFAULT_WINDOW_MINUTES)));
    const limit = Math.min(ANOMALIES_MAX_ROWS, Math.max(1, Math.round(query.data.limit ?? 100)));
    const now = new Date();
    const [rows, heartbeat] = await Promise.all([
      prisma.anomaly.findMany({
        where: { project_id: auth.projectId, ts: { gte: new Date(now.getTime() - windowMinutes * 60_000) } },
        orderBy: [{ ts: "desc" }, { z: "desc" }],
        take: limit,
        select: { id: true, kind: true, ts: true, value: true, mean: true, stddev: true, z: true, summary: true, created_at: true, device: { select: { id: true, name: true } } },
      }),
      prisma.scheduledJobHeartbeat.findUnique({ where: { job: ANOMALY_SCAN_JOB } }),
    ]);
    return {
      windowMinutes,
      scan: anomalyScanIsStale(heartbeat?.last_ok_at, now, resolveAnomalyScanConfig()) ? "unavailable" : "ok",
      anomalies: rows.map((a) => ({
        id: a.id,
        kind: a.kind,
        ts: a.ts.toISOString(),
        device: a.device ? { id: a.device.id, name: a.device.name } : null,
        value: a.value,
        mean: a.mean,
        stddev: a.stddev,
        z: a.z,
        summary: a.summary,
        created_at: a.created_at.toISOString(),
      })),
    };
  });
}
