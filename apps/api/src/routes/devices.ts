import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { prisma } from "../lib/db.js";
import { requireSessionUser } from "../lib/auth-session.js";
import { resolveReadProjectIdWithSession } from "../lib/read-project-request.js";
import { canManageDevices, getMembershipRoleForProject } from "../lib/org-permissions.js";
import { loadPlanContextForProject } from "../lib/plan-enforcement.js";
import {
  createDevice,
  deviceCreateSchema,
  devicePatchSchema,
  devicePublicView,
  findDevice,
  listDevices,
  requestPollNow,
  softDeleteDevice,
  updateDevice,
} from "../lib/devices.js";
import { deviceUptimePercent, latestInterfaceStatus, queryDeviceSamples } from "../lib/device-samples.js";
import { DEVICE_POLLER_JOB, pollerIsStale, resolvePollerConfig } from "../lib/device-poller.js";

type IdParams = { Params: { id: string } };

function parseDate(raw: string | undefined): Date | undefined | null {
  if (raw === undefined || raw === "") return undefined;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

export async function deviceRoutes(app: FastifyInstance) {
  async function scope(request: FastifyRequest, reply: FastifyReply, write = false) {
    const session = await requireSessionUser(request, reply);
    if (!session) return null;
    const projectId = await resolveReadProjectIdWithSession(request, reply, session);
    if (!projectId) return null;
    const canEdit = canManageDevices(await getMembershipRoleForProject(session.userId, projectId));
    if (write && !canEdit) {
      reply.code(403).send({ error: "Owner or editor required" });
      return null;
    }
    reply.header("Cache-Control", "no-store");
    return { projectId, canEdit };
  }

  app.get("/project/devices", async (request, reply) => {
    const auth = await scope(request, reply);
    if (!auth) return;
    const [devices, heartbeat, plan] = await Promise.all([
      listDevices(prisma, auth.projectId),
      prisma.scheduledJobHeartbeat.findUnique({ where: { job: DEVICE_POLLER_JOB } }),
      loadPlanContextForProject(prisma, auth.projectId),
    ]);
    return {
      devices,
      canEdit: auth.canEdit,
      poller: pollerIsStale(heartbeat?.last_ok_at, new Date(), resolvePollerConfig()) ? "unavailable" : "ok",
      limit: plan?.limits.maxDevicesPerProject ?? null,
    };
  });

  app.post("/project/devices", async (request, reply) => {
    const auth = await scope(request, reply, true);
    if (!auth) return;
    const parsed = deviceCreateSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "Invalid device" });
    const plan = await loadPlanContextForProject(prisma, auth.projectId);
    if (!plan) return reply.code(404).send({ error: "Project not found" });
    const result = await createDevice(prisma, auth.projectId, parsed.data, plan.limits.maxDevicesPerProject);
    if (!result.ok) return reply.code(result.status).send({ error: result.error });
    return reply.code(201).send(result.device);
  });

  app.get<IdParams>("/project/devices/:id", async (request, reply) => {
    const auth = await scope(request, reply);
    if (!auth) return;
    const device = await findDevice(prisma, auth.projectId, request.params.id);
    if (!device) return reply.code(404).send({ error: "Device not found" });
    const uptime24h = await deviceUptimePercent(prisma, device.id, 24 * 60);
    return { ...devicePublicView(device), uptime_24h_pct: uptime24h };
  });

  app.patch<IdParams>("/project/devices/:id", async (request, reply) => {
    const auth = await scope(request, reply, true);
    if (!auth) return;
    const parsed = devicePatchSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "Invalid patch" });
    const result = await updateDevice(prisma, auth.projectId, request.params.id, parsed.data);
    if (!result.ok) return reply.code(result.status).send({ error: result.error });
    return result.device;
  });

  app.delete<IdParams>("/project/devices/:id", async (request, reply) => {
    const auth = await scope(request, reply, true);
    if (!auth) return;
    const ok = await softDeleteDevice(prisma, auth.projectId, request.params.id);
    if (!ok) return reply.code(404).send({ error: "Device not found" });
    return { ok: true };
  });

  app.post<IdParams>("/project/devices/:id/poll-now", async (request, reply) => {
    const auth = await scope(request, reply, true);
    if (!auth) return;
    const ok = await requestPollNow(prisma, auth.projectId, request.params.id);
    if (!ok) return reply.code(404).send({ error: "Device not found or disabled" });
    return { ok: true };
  });

  app.get<IdParams & { Querystring: { from?: string; to?: string; bucket?: string } }>("/project/devices/:id/samples", async (request, reply) => {
    const auth = await scope(request, reply);
    if (!auth) return;
    const device = await findDevice(prisma, auth.projectId, request.params.id);
    if (!device) return reply.code(404).send({ error: "Device not found" });
    const from = parseDate(request.query.from);
    const to = parseDate(request.query.to);
    if (from === null || to === null) return reply.code(400).send({ error: "Invalid from/to" });
    let bucketSeconds: number | null = null;
    if (request.query.bucket !== undefined && request.query.bucket !== "") {
      bucketSeconds = Number(request.query.bucket);
      if (!Number.isInteger(bucketSeconds)) return reply.code(400).send({ error: "Invalid bucket" });
    }
    const points = await queryDeviceSamples(prisma, device.id, { from, to, bucketSeconds });
    if ("error" in points) return reply.code(400).send({ error: points.error });
    return { device_id: device.id, points };
  });

  app.get<IdParams>("/project/devices/:id/interfaces", async (request, reply) => {
    const auth = await scope(request, reply);
    if (!auth) return;
    const device = await findDevice(prisma, auth.projectId, request.params.id);
    if (!device) return reply.code(404).send({ error: "Device not found" });
    const latest = await latestInterfaceStatus(prisma, device.id);
    return { device_id: device.id, ts: latest?.ts ?? null, interfaces: latest?.interfaces ?? {} };
  });
}
