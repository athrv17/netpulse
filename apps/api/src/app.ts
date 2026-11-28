import { checkInManagementRoutes, checkInPingRoutes } from "./routes/checkins.js";
import { deviceRoutes } from "./routes/devices.js";
import { deviceIngestRoutes } from "./routes/device-ingest.js";
import { wsEnabled, wsRoutes, wsTicketRoutes } from "./routes/ws.js";
import { aiRoutes } from "./routes/ai-chat.js";
import { setSampleEventBus } from "./lib/sample-events.js";
import { PostgresSampleEventBus, resolveSampleBusKind } from "./lib/sample-events-postgres.js";
import { getSampleSink } from "./lib/sample-sink.js";
import { getRedis, isRedisConfigured } from "./lib/redis.js";
import { setWsTicketStore } from "./lib/ws-tickets.js";
import { RedisWsTicketStore } from "./lib/ws-tickets-redis.js";
import { setIncidentSummaryCache } from "./lib/incident-summary.js";
import { RedisIncidentSummaryCache } from "./lib/incident-summary-redis.js";
import websocket from "@fastify/websocket";
import { redactSecrets } from "./lib/checkin-secrets.js";
import { signupStatsRoutes } from "./routes/signup-stats.js";
import cors, { type FastifyCorsOptionsDelegateCallback } from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyInstance } from "fastify";
import { clientIpKeyGenerator, ingestKeyGenerator, registerIpDiagnostics } from "./lib/client-ip.js";
import { prisma } from "./lib/db.js";
import { buildHealthResponse } from "./lib/health.js";
import { resolveCorsOptionsForRequest } from "./lib/cors-config.js";
import { genReqId, registerObservabilityHooks } from "./lib/observability.js";
import { registerSecurityHeaders } from "./lib/security-headers.js";
import {
  rateLimitMaxAi,
  rateLimitMaxApi,
  rateLimitMaxAuth,
  rateLimitMaxIngest,
  rateLimitMaxMcp,
  rateLimitMaxPublic,
  RATE_LIMIT_WINDOW_MS,
} from "./lib/rate-limit-env.js";
import { ingestRoutes } from "./routes/ingest.js";
import { apiRoutes } from "./routes/api.js";
import { authRoutes } from "./routes/auth.js";
import { contactRoutes } from "./routes/contact.js";
import { marketingRoutes } from "./routes/marketing.js";
import { projectDashboardRoutes } from "./routes/project-dashboard.js";
import { billingRoutes } from "./routes/billing.js";
import { affiliatesAdminRoutes } from "./routes/affiliates-admin.js";
import { affiliateApplicationRoutes } from "./routes/affiliate-applications.js";
import { briefRoutes } from "./routes/brief.js";
import { registerStripeWebhookIfConfigured } from "./routes/stripe-webhook.js";

import { mcpRoutes } from "./routes/mcp.js";
import { mcpTokenRoutes } from "./routes/mcp-tokens.js";

const PAYLOAD_LIMIT = 200 * 1024; // 200 KB

/**
 * Build the Fastify app (no listen). Used by the server entrypoint and Vitest `inject()`.
 */
export async function createApp(): Promise<FastifyInstance> {
  const isTest = process.env.NODE_ENV === "test";

  const app = Fastify({
    logger: isTest ? false : {
      serializers: {
        req(request) { return { method: request.method, url: redactSecrets(request.url ?? ""), id: request.id }; },
        err(error) { return { type: error.name, message: redactSecrets(error.message ?? ""), stack: redactSecrets(error.stack ?? "") }; },
      },
      // Filter the serialized line too, including arbitrary log fields/messages.
      stream: { write(line) { process.stdout.write(redactSecrets(line)); } },
    },
    bodyLimit: PAYLOAD_LIMIT,
    genReqId,
  });

  registerObservabilityHooks(app);
  registerIpDiagnostics(app);
  registerSecurityHeaders(app);
  // Dedicated read credentials never fall through to legacy unauthenticated reads.
  app.addHook("onRequest", async (request, reply) => {
    if (/^Bearer\s+tt_read_/i.test(request.headers.authorization ?? "") && request.url.split("?")[0] !== "/mcp") {
      return reply.code(401).send({ error: "Read tokens are accepted only on /mcp" });
    }
  });

  const corsDelegator: FastifyCorsOptionsDelegateCallback = (req, callback) => {
    callback(null, resolveCorsOptionsForRequest(req));
  };

  await app.register(cors, { delegator: corsDelegator });

  if (!isTest) {
    // Resolve the sink once at startup so NETPULSE_SAMPLE_SINK=redis without REDIS_URL fails loudly here.
    app.log.info({ sampleSink: getSampleSink().kind }, "sample sink");
  }

  if (wsEnabled()) {
    // Behind a load balancer the ticket issued by one instance is redeemed on another.
    if (!isTest && isRedisConfigured()) {
      setWsTicketStore(new RedisWsTicketStore(getRedis()));
      // Incident summaries are cached across instances too, so a second click on another instance is free.
      setIncidentSummaryCache(new RedisIncidentSummaryCache(getRedis()));
    }
    // The poller and other API instances publish through Postgres NOTIFY; this instance LISTENs and
    // fans out to its sockets. Tests keep the in-memory bus.
    if (resolveSampleBusKind() === "postgres") {
      const bus = new PostgresSampleEventBus(prisma, process.env.DATABASE_URL, { listen: true });
      await bus.start();
      setSampleEventBus(bus);
      app.addHook("onClose", async () => {
        await bus.stop();
      });
    }
    // Live device updates. Auth happens inside the handler via a single-use ticket, so the
    // upgrade itself is only IP rate limited.
    await app.register(websocket, { options: { maxPayload: 16 * 1024 } });
    await app.register(
      async function wsScope(f) {
        await f.register(rateLimit, {
          max: rateLimitMaxApi(isTest),
          timeWindow: RATE_LIMIT_WINDOW_MS,
          keyGenerator: clientIpKeyGenerator,
        });
        await f.register(wsRoutes);
      },
      { prefix: "/ws" }
    );
  }

  await registerStripeWebhookIfConfigured(app, { isTest });
  await app.register(async function mcpScope(f) {
    await f.register(rateLimit, {
      max: rateLimitMaxMcp(isTest),
      timeWindow: RATE_LIMIT_WINDOW_MS,
      keyGenerator: clientIpKeyGenerator,
    });
    await f.register(mcpRoutes);
  });
  await app.register(signupStatsRoutes);

  await app.register(
    async function publicSurface(f) {
      await f.register(rateLimit, {
        max: rateLimitMaxPublic(isTest),
        timeWindow: RATE_LIMIT_WINDOW_MS,
        keyGenerator: clientIpKeyGenerator,
      });
      // Set HEALTH_CHECK_DATABASE=true in production (or staging) to verify DB connectivity; omit in dev if you prefer a dependency-free /health.
      // Optional HEALTH_DETAILED=true adds uptime and Node version (no secrets). See DEPLOYMENT.md.
      f.get("/health", async (_req, reply) => {
        const { statusCode, body } = await buildHealthResponse(prisma);
        return reply.code(statusCode).send(body);
      });
      f.get("/", async (_req, reply) =>
        reply.code(200).send({ service: "netpulse-api", ok: true })
      );
    }
  );

  await app.register(
    async function ingestScope(f) {
      await f.register(rateLimit, {
        max: rateLimitMaxIngest(isTest),
        timeWindow: RATE_LIMIT_WINDOW_MS,
        keyGenerator: ingestKeyGenerator,
      });
      await f.register(ingestRoutes);
      await f.register(deviceIngestRoutes);
    },
    { prefix: "/ingest" }
  );

  await app.register(async function checkInScope(f) {
    await f.register(rateLimit, { max: 600, timeWindow: RATE_LIMIT_WINDOW_MS, keyGenerator: clientIpKeyGenerator });
    await f.register(checkInPingRoutes);
  }, { prefix: "/checkin" });

  await app.register(
    async function authScope(f) {
      await f.register(rateLimit, {
        max: rateLimitMaxAuth(isTest),
        timeWindow: RATE_LIMIT_WINDOW_MS,
        keyGenerator: clientIpKeyGenerator,
      });
      await f.register(authRoutes);
    },
    { prefix: "/api" }
  );

  await app.register(
    async function contactScope(f) {
      await f.register(rateLimit, {
        max: rateLimitMaxPublic(isTest),
        timeWindow: RATE_LIMIT_WINDOW_MS,
        keyGenerator: clientIpKeyGenerator,
      });
      await f.register(contactRoutes);
      await f.register(marketingRoutes);
      await f.register(affiliateApplicationRoutes);
    },
    { prefix: "/api" }
  );

  await app.register(
    async function apiScope(f) {
      await f.register(rateLimit, {
        max: rateLimitMaxApi(isTest),
        timeWindow: RATE_LIMIT_WINDOW_MS,
        keyGenerator: clientIpKeyGenerator,
      });
      await f.register(apiRoutes);
      await f.register(projectDashboardRoutes);
      await f.register(checkInManagementRoutes);
      await f.register(deviceRoutes);
      await f.register(wsTicketRoutes);
      await f.register(briefRoutes);
      await f.register(mcpTokenRoutes);
      await f.register(billingRoutes);
      await f.register(affiliatesAdminRoutes);
    },
    { prefix: "/api" }
  );

  // AI assistant (Phase 5): own, lower rate limit because one chat turn can mean several model calls.
  await app.register(
    async function aiScope(f) {
      await f.register(rateLimit, {
        max: rateLimitMaxAi(isTest),
        timeWindow: RATE_LIMIT_WINDOW_MS,
        keyGenerator: clientIpKeyGenerator,
      });
      await f.register(aiRoutes);
    },
    { prefix: "/api" }
  );

  return app;
}
