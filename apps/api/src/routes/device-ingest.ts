import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../lib/db.js";
import { createIngestAuthPreHandler, requireIngestProjectId } from "../middleware/ingest-auth.js";
import { addIngestUnits } from "../lib/usage-meter.js";
import { MAX_SAMPLE_ERROR_LENGTH } from "../lib/device-samples.js";
import { storeDeviceSamples } from "../lib/sample-sink.js";

export const MAX_DEVICE_SAMPLES_PER_REQUEST = 500;

const sampleSchema = z.object({
  deviceId: z.string().uuid(),
  ts: z.string().datetime().optional(),
  reachable: z.boolean(),
  uptimeSeconds: z.number().int().min(0).nullable().optional(),
  ifOperStatus: z.record(z.string().regex(/^\d+$/), z.string().max(32)).nullable().optional(),
  latencyMs: z.number().min(0).max(600_000).nullable().optional(),
  packetLossPct: z.number().min(0).max(100).nullable().optional(),
  error: z.string().max(MAX_SAMPLE_ERROR_LENGTH * 4).nullable().optional(),
});

export const deviceSamplesBodySchema = z.object({
  samples: z.array(sampleSchema).min(1).max(MAX_DEVICE_SAMPLES_PER_REQUEST),
});

/**
 * `POST /ingest/device-samples`: a remote agent (or the k6 load test) pushes samples for devices
 * the central poller cannot reach. Every deviceId must belong to the API key's project.
 */
export async function deviceIngestRoutes(app: FastifyInstance) {
  app.addHook("preHandler", createIngestAuthPreHandler(prisma));

  app.post("/device-samples", async (request, reply) => {
    const projectId = requireIngestProjectId(request);
    const parsed = deviceSamplesBodySchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid device samples payload" });
    const ids = [...new Set(parsed.data.samples.map((s) => s.deviceId))];
    const owned = await prisma.device.findMany({
      where: { id: { in: ids }, project_id: projectId, deleted_at: null },
      select: { id: true },
    });
    if (owned.length !== ids.length) return reply.code(404).send({ error: "One or more devices do not belong to this project" });
    const now = new Date();
    await storeDeviceSamples(
      prisma,
      parsed.data.samples.map((s) => ({
        deviceId: s.deviceId,
        ts: s.ts ? new Date(s.ts) : now,
        reachable: s.reachable,
        uptimeSeconds: s.uptimeSeconds ?? null,
        ifOperStatus: s.ifOperStatus ?? null,
        latencyMs: s.latencyMs ?? null,
        packetLossPct: s.packetLossPct ?? null,
        error: s.error ?? null,
      })),
      now
    );
    await addIngestUnits(prisma, projectId, parsed.data.samples.length);
    return reply.code(204).send();
  });
}
