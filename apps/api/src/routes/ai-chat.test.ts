import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { MockLanguageModelV2, simulateReadableStream } from "ai/test";
const mocks = vi.hoisted(() => ({
  session: vi.fn(), project: vi.fn(), heartbeat: vi.fn(), anomalyFindMany: vi.fn(), projectFindUnique: vi.fn(), audit: vi.fn(),
  deviceFindMany: vi.fn(), deviceFindFirst: vi.fn(), alertFindMany: vi.fn(), devFindMany: vi.fn(),
}));
vi.mock("../lib/db.js", () => ({
  prisma: {
    scheduledJobHeartbeat: { findUnique: mocks.heartbeat },
    anomaly: { findMany: mocks.anomalyFindMany },
    project: { findUnique: mocks.projectFindUnique },
    device: { findMany: mocks.deviceFindMany, findFirst: mocks.deviceFindFirst },
    alertEvent: { findMany: mocks.alertFindMany },
  },
}));
vi.mock("../lib/auth-session.js", () => ({ requireSessionUser: mocks.session }));
vi.mock("../lib/read-project-request.js", () => ({ resolveReadProjectIdWithSession: mocks.project }));
vi.mock("../lib/audit-log.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../lib/audit-log.js")>()), recordOrganizationAuditEvent: mocks.audit }));
import { aiRoutes, chatBodySchema, sanitizeChatMessages } from "./ai-chat.js";
import { setAiModelForTests } from "../lib/ai-provider.js";
import { resetIncidentSummaryCache } from "../lib/incident-summary.js";

const DEV = "11111111-1111-4111-8111-111111111111";
const ai = { NETPULSE_AI_BASE_URL: "http://127.0.0.1:11434/v1", NETPULSE_AI_MODEL: "qwen2.5:7b" };

async function build() {
  const app = Fastify();
  await app.register(aiRoutes, { prefix: "/api" });
  return app;
}

function textStreamModel(text: string) {
  return new MockLanguageModelV2({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: "stream-start", warnings: [] },
          { type: "text-start", id: "t" },
          { type: "text-delta", id: "t", delta: text },
          { type: "text-end", id: "t" },
          { type: "finish", finishReason: "stop", usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } },
        ],
      }),
    }),
  });
}

/** One tool call step followed by a text answer. */
function toolThenTextModel() {
  let call = 0;
  return new MockLanguageModelV2({
    doStream: async () => {
      call += 1;
      if (call === 1) {
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: "stream-start", warnings: [] },
              { type: "tool-input-start", id: "c1", toolName: "listDevices" },
              { type: "tool-input-delta", id: "c1", delta: "{}" },
              { type: "tool-input-end", id: "c1" },
              { type: "tool-call", toolCallId: "c1", toolName: "listDevices", input: "{}" },
              { type: "finish", finishReason: "tool-calls", usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } },
            ],
          }),
        };
      }
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "t" },
            { type: "text-delta", id: "t", delta: "core-sw-01 is down." },
            { type: "text-end", id: "t" },
            { type: "finish", finishReason: "stop", usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } },
          ],
        }),
      };
    },
  });
}

const userMessage = (text: string) => ({ id: "u1", role: "user", parts: [{ type: "text", text }] });

beforeEach(() => {
  vi.clearAllMocks();
  resetIncidentSummaryCache();
  // Start every test unconfigured regardless of the developer's .env; tests opt in with stubEnv.
  vi.stubEnv("NETPULSE_AI_BASE_URL", "");
  vi.stubEnv("NETPULSE_AI_MODEL", "");
  vi.stubEnv("NETPULSE_AI_API_KEY", "");
  mocks.session.mockResolvedValue({ userId: "u" });
  mocks.project.mockResolvedValue("p1");
  mocks.heartbeat.mockResolvedValue({ last_ok_at: new Date() });
  mocks.anomalyFindMany.mockResolvedValue([]);
  mocks.alertFindMany.mockResolvedValue([]);
  mocks.projectFindUnique.mockResolvedValue({ organization_id: "org1" });
  mocks.deviceFindMany.mockResolvedValue([{ id: DEV, name: "core-sw-01", host: "10.0.0.1", type: "SWITCH", enabled: true, last_sample_at: null, last_reachable: false, last_latency_ms: null, last_error: null }]);
  mocks.deviceFindFirst.mockResolvedValue(null);
});
afterEach(() => { vi.unstubAllEnvs(); setAiModelForTests(null); });

describe("sanitizeChatMessages", () => {
  it("keeps text parts only, drops tool parts and empties, caps size, requires a trailing user message", () => {
    const ok = sanitizeChatMessages(chatBodySchema.parse({ messages: [
      { role: "assistant", parts: [{ type: "tool-listDevices", state: "output-available", output: { devices: [] } }, { type: "text", text: "hi" }] },
      { role: "assistant", parts: [{ type: "step-start" }] },
      userMessage("which devices are down?"),
    ] }).messages);
    expect(ok).toEqual({ ok: true, messages: [
      { id: "m0", role: "assistant", parts: [{ type: "text", text: "hi" }] },
      { id: "u1", role: "user", parts: [{ type: "text", text: "which devices are down?" }] },
    ] });
    expect(sanitizeChatMessages([{ role: "assistant", parts: [{ type: "text", text: "x" }] }])).toEqual({ ok: false, error: "Last message must be from the user" });
    expect(sanitizeChatMessages([userMessage("a".repeat(5000))])).toMatchObject({ ok: false });
    expect(chatBodySchema.safeParse({ messages: [] }).success).toBe(false);
    expect(chatBodySchema.safeParse({ messages: Array.from({ length: 31 }, () => userMessage("x")) }).success).toBe(false);
    expect(chatBodySchema.safeParse({ messages: [{ role: "system", parts: [] }] }).success).toBe(false);
  });
});

describe("AI routes", () => {
  it("GET /api/ai/status reports configuration and scan health without secrets", async () => {
    const app = await build();
    expect((await app.inject({ url: "/api/ai/status" })).json()).toEqual({ configured: false, model: null, provider: null, anomalyScan: "ok" });
    vi.stubEnv("NETPULSE_AI_BASE_URL", ai.NETPULSE_AI_BASE_URL); vi.stubEnv("NETPULSE_AI_MODEL", ai.NETPULSE_AI_MODEL); vi.stubEnv("NETPULSE_AI_API_KEY", "secret");
    mocks.heartbeat.mockResolvedValue(null);
    const res = await app.inject({ url: "/api/ai/status" });
    expect(res.json()).toEqual({ configured: true, model: "qwen2.5:7b", provider: "127.0.0.1:11434", anomalyScan: "unavailable" });
    expect(res.body).not.toContain("secret");
    expect(res.headers["cache-control"]).toBe("no-store");
    await app.close();
  });

  it("requires a session and a project", async () => {
    const app = await build();
    mocks.session.mockImplementation(async (_r: unknown, reply: { code: (n: number) => { send: (b: unknown) => void } }) => { reply.code(401).send({ error: "Unauthorized" }); return null; });
    expect((await app.inject({ method: "POST", url: "/api/ai/chat", payload: { messages: [userMessage("hi")] } })).statusCode).toBe(401);
    expect((await app.inject({ url: "/api/project/anomalies" })).statusCode).toBe(401);
    await app.close();
  });

  it("POST /api/ai/chat answers 503 when not configured and 400 for bad bodies", async () => {
    const app = await build();
    expect((await app.inject({ method: "POST", url: "/api/ai/chat", payload: { messages: [userMessage("hi")] } })).statusCode).toBe(503);
    vi.stubEnv("NETPULSE_AI_BASE_URL", ai.NETPULSE_AI_BASE_URL); vi.stubEnv("NETPULSE_AI_MODEL", ai.NETPULSE_AI_MODEL);
    expect((await app.inject({ method: "POST", url: "/api/ai/chat", payload: { messages: "nope" } })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/api/ai/chat", payload: { messages: [{ role: "assistant", parts: [{ type: "text", text: "x" }] }] } })).statusCode).toBe(400);
    expect(mocks.audit).not.toHaveBeenCalled();
    await app.close();
  });

  it("POST /api/ai/chat streams UI message parts from the model and audits the call", async () => {
    vi.stubEnv("NETPULSE_AI_BASE_URL", ai.NETPULSE_AI_BASE_URL); vi.stubEnv("NETPULSE_AI_MODEL", ai.NETPULSE_AI_MODEL);
    const model = textStreamModel("All devices are up.");
    setAiModelForTests(model);
    const app = await build();
    const res = await app.inject({ method: "POST", url: "/api/ai/chat", payload: { messages: [userMessage("status?")] } });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/event-stream");
    expect(res.headers["cache-control"]).toContain("no-store");
    expect(res.body).toContain('"type":"text-delta"');
    expect(res.body).toContain("All devices are up.");
    expect(res.body).toContain('"type":"finish"');
    expect(mocks.audit).toHaveBeenCalledWith(expect.anything(), "org1", "u", "ai.chat", "project:p1");
    const prompt = model.doStreamCalls[0]!.prompt;
    expect(prompt[0]!.role).toBe("system");
    expect(JSON.stringify(prompt[0]!.content)).toContain("NetPulse assistant");
    expect(model.doStreamCalls[0]!.tools?.map((t) => t.name).sort()).toEqual(["getDeviceSamples", "getDeviceUptime", "getErrorSummary", "listAnomalies", "listDevices", "listRecentAlerts"]);
    await app.close();
  });

  it("POST /api/ai/chat executes a tool call against the project and continues to the answer", async () => {
    vi.stubEnv("NETPULSE_AI_BASE_URL", ai.NETPULSE_AI_BASE_URL); vi.stubEnv("NETPULSE_AI_MODEL", ai.NETPULSE_AI_MODEL);
    const model = toolThenTextModel();
    setAiModelForTests(model);
    const app = await build();
    const res = await app.inject({ method: "POST", url: "/api/ai/chat", payload: { messages: [userMessage("which devices are down?")] } });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('"toolName":"listDevices"');
    expect(res.body).toContain('"type":"tool-output-available"');
    expect(res.body).toContain("core-sw-01 is down.");
    expect(mocks.deviceFindMany.mock.calls[0]![0]).toMatchObject({ where: { project_id: "p1", deleted_at: null } });
    expect(model.doStreamCalls).toHaveLength(2);
    await app.close();
  });

  it("POST /api/ai/incident-summary returns the generated summary and clamps the window", async () => {
    vi.stubEnv("NETPULSE_AI_BASE_URL", ai.NETPULSE_AI_BASE_URL); vi.stubEnv("NETPULSE_AI_MODEL", ai.NETPULSE_AI_MODEL);
    setAiModelForTests(new MockLanguageModelV2({
      doGenerate: async () => ({ content: [{ type: "text", text: "Impact: core-sw-01 unreachable." }], finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, warnings: [] }),
    }));
    const app = await build();
    const res = await app.inject({ method: "POST", url: "/api/ai/incident-summary", payload: { windowMinutes: 1 } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ summary: "Impact: core-sw-01 unreachable.", windowMinutes: 5, usedModel: true, cached: false, counts: { unreachable: 1 } });
    expect(mocks.audit).toHaveBeenCalledWith(expect.anything(), "org1", "u", "ai.incident_summary", "project:p1");
    const again = await app.inject({ method: "POST", url: "/api/ai/incident-summary", payload: { windowMinutes: 1 } });
    expect(again.json().cached).toBe(true);
    await app.close();
  });

  it("GET /api/project/anomalies lists rows with device names and scan status", async () => {
    mocks.anomalyFindMany.mockResolvedValue([{ id: "a1", kind: "LATENCY", ts: new Date("2026-11-28T11:30:00.000Z"), value: 400, mean: 10, stddev: 1, z: 9, summary: null, created_at: new Date("2026-11-28T11:35:00.000Z"), device: { id: DEV, name: "core-sw-01" } }]);
    const app = await build();
    const res = await app.inject({ url: "/api/project/anomalies?windowMinutes=60&limit=5" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ windowMinutes: 60, scan: "ok", anomalies: [{ id: "a1", kind: "LATENCY", ts: "2026-11-28T11:30:00.000Z", device: { id: DEV, name: "core-sw-01" }, value: 400, mean: 10, stddev: 1, z: 9, summary: null, created_at: "2026-11-28T11:35:00.000Z" }] });
    expect(mocks.anomalyFindMany.mock.calls[0]![0]).toMatchObject({ where: { project_id: "p1" }, take: 5 });
    expect((await app.inject({ url: "/api/project/anomalies?windowMinutes=abc" })).statusCode).toBe(400);
    await app.close();
  });
});
