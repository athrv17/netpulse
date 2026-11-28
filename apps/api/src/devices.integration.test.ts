import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { createApp } from "./app.js";
import { prisma } from "./lib/db.js";
import { createProjectApiKey } from "./lib/create-project-api-key.js";
import { insertDeviceSamples } from "./lib/device-samples.js";

describe.skipIf(process.env.RUN_DB_INTEGRATION_TESTS !== "true")("devices database integration", () => {
  let app: FastifyInstance;
  let orgId: string;
  let projectId: string;
  let otherProjectId: string;
  let ownerId: string;
  let viewerId: string;
  let ownerSession: string;
  let viewerSession: string;
  const body = { name: "core-sw-01", host: "10.0.0.1", type: "SWITCH", community: "public" };

  beforeEach(async () => {
    vi.stubEnv("CHECKIN_ENCRYPTION_KEY", "cd".repeat(32));
    vi.stubEnv("NETPULSE_ALLOW_PRIVATE_TARGETS", "true");
    const org = await prisma.organization.create({
      data: { name: "Device test", projects: { create: [{ name: "Net", slug: randomUUID() }, { name: "Other", slug: randomUUID() }] } },
      include: { projects: true },
    });
    orgId = org.id;
    projectId = org.projects[0]!.id;
    otherProjectId = org.projects[1]!.id;
    async function user(role: "OWNER" | "VIEWER") {
      return prisma.user.create({
        data: { email: `${randomUUID()}@device.test`, password_hash: "not-a-login", memberships: { create: { organization_id: orgId, role } }, sessions: { create: { expires_at: new Date(Date.now() + 3600_000) } } },
        include: { sessions: true },
      });
    }
    const owner = await user("OWNER");
    const viewer = await user("VIEWER");
    ownerId = owner.id; ownerSession = owner.sessions[0]!.id; viewerId = viewer.id; viewerSession = viewer.sessions[0]!.id;
    app = await createApp();
  });

  afterEach(async () => {
    if (app) await app.close();
    if (orgId) await prisma.organization.delete({ where: { id: orgId } });
    await prisma.user.deleteMany({ where: { id: { in: [ownerId, viewerId].filter(Boolean) } } });
    vi.unstubAllEnvs();
  });

  const headers = (session: string) => ({ authorization: `Bearer ${session}`, "x-project-id": projectId });

  it("owner creates a device; the stored secret is encrypted and never returned", async () => {
    const created = await app.inject({ method: "POST", url: "/api/project/devices", headers: headers(ownerSession), payload: body });
    expect(created.statusCode).toBe(201);
    const device = created.json();
    expect(device).toMatchObject({ name: "core-sw-01", host: "10.0.0.1", snmp_version: "V2C", snmp_port: 161, enabled: true });
    expect(JSON.stringify(device)).not.toMatch(/public|snmp_secret|lease_/);
    const row = await prisma.device.findUniqueOrThrow({ where: { id: device.id } });
    expect(row.snmp_secret_encrypted.startsWith("v1.")).toBe(true);
    expect(row.snmp_secret_encrypted).not.toContain("public");
    expect(row.next_poll_at).not.toBeNull();
    // Poller status comes from the shared heartbeat row, so set it explicitly: a developer's live poller
    // against the same database must not change the outcome.
    const pollerJob = "device-poller";
    const stale = new Date(Date.now() - 24 * 3600_000);
    await prisma.scheduledJobHeartbeat.upsert({ where: { job: pollerJob }, create: { job: pollerJob, last_ok_at: stale }, update: { last_ok_at: stale } });
    const list = await app.inject({ url: "/api/project/devices", headers: headers(ownerSession) });
    expect(list.json().devices).toHaveLength(1);
    expect(list.json().canEdit).toBe(true);
    expect(list.json().poller).toBe("unavailable");
    const fresh = new Date();
    await prisma.scheduledJobHeartbeat.upsert({ where: { job: pollerJob }, create: { job: pollerJob, last_ok_at: fresh }, update: { last_ok_at: fresh } });
    const live = await app.inject({ url: "/api/project/devices", headers: headers(ownerSession) });
    expect(live.json().poller).toBe("ok");
  });

  it("viewers can read but not write", async () => {
    const created = await app.inject({ method: "POST", url: "/api/project/devices", headers: headers(ownerSession), payload: body });
    const id = created.json().id as string;
    expect((await app.inject({ url: "/api/project/devices", headers: headers(viewerSession) })).json().canEdit).toBe(false);
    expect((await app.inject({ method: "POST", url: "/api/project/devices", headers: headers(viewerSession), payload: { ...body, host: "10.0.0.2" } })).statusCode).toBe(403);
    expect((await app.inject({ method: "PATCH", url: `/api/project/devices/${id}`, headers: headers(viewerSession), payload: { enabled: false } })).statusCode).toBe(403);
    expect((await app.inject({ method: "DELETE", url: `/api/project/devices/${id}`, headers: headers(viewerSession) })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: `/api/project/devices/${id}/poll-now`, headers: headers(viewerSession) })).statusCode).toBe(403);
  });

  it("devices from another project are invisible (404), and soft-delete hides the row", async () => {
    const foreign = await prisma.device.create({
      data: { project_id: otherProjectId, name: "x", host: "10.9.9.9", type: "AP", snmp_secret_encrypted: "v1.aa.bb" },
    });
    expect((await app.inject({ url: `/api/project/devices/${foreign.id}`, headers: headers(ownerSession) })).statusCode).toBe(404);
    expect((await app.inject({ method: "PATCH", url: `/api/project/devices/${foreign.id}`, headers: headers(ownerSession), payload: { name: "pwned" } })).statusCode).toBe(404);
    const created = await app.inject({ method: "POST", url: "/api/project/devices", headers: headers(ownerSession), payload: body });
    const id = created.json().id as string;
    expect((await app.inject({ method: "DELETE", url: `/api/project/devices/${id}`, headers: headers(ownerSession) })).json()).toEqual({ ok: true });
    expect((await app.inject({ url: "/api/project/devices", headers: headers(ownerSession) })).json().devices).toHaveLength(0);
    expect((await app.inject({ url: `/api/project/devices/${id}`, headers: headers(ownerSession) })).statusCode).toBe(404);
    // Re-adding the same host/port after a soft delete must work.
    expect((await app.inject({ method: "POST", url: "/api/project/devices", headers: headers(ownerSession), payload: body })).statusCode).toBe(201);
  });

  it("rejects duplicate host/port and enforces credentials on version change", async () => {
    const created = await app.inject({ method: "POST", url: "/api/project/devices", headers: headers(ownerSession), payload: body });
    const id = created.json().id as string;
    expect((await app.inject({ method: "POST", url: "/api/project/devices", headers: headers(ownerSession), payload: { ...body, name: "dup" } })).statusCode).toBe(409);
    expect((await app.inject({ method: "PATCH", url: `/api/project/devices/${id}`, headers: headers(ownerSession), payload: { snmpVersion: "V3" } })).statusCode).toBe(400);
    const ok = await app.inject({
      method: "PATCH", url: `/api/project/devices/${id}`, headers: headers(ownerSession),
      payload: { snmpVersion: "V3", v3: { user: "monitor", level: "authNoPriv", authProtocol: "sha", authKey: "longenoughkey" } },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().snmp_version).toBe("V3");
  });

  it("samples endpoint buckets and interfaces endpoint returns the latest map", async () => {
    const created = await app.inject({ method: "POST", url: "/api/project/devices", headers: headers(ownerSession), payload: body });
    const id = created.json().id as string;
    const base = Date.now() - 10 * 60_000;
    await insertDeviceSamples(
      prisma,
      Array.from({ length: 10 }, (_, i) => ({
        deviceId: id, ts: new Date(base + i * 60_000), reachable: i !== 4, latencyMs: 10 + i, packetLossPct: 0,
        ifOperStatus: { "1": "up", "2": i === 9 ? "down" : "up" },
      }))
    );
    const raw = await app.inject({ url: `/api/project/devices/${id}/samples`, headers: headers(ownerSession) });
    expect(raw.statusCode).toBe(200);
    expect(raw.json().points).toHaveLength(10);
    const bucketed = await app.inject({ url: `/api/project/devices/${id}/samples?bucket=300`, headers: headers(ownerSession) });
    expect(bucketed.statusCode).toBe(200);
    const points = bucketed.json().points as Array<{ reachable: boolean; samples: number }>;
    expect(points.length).toBeGreaterThanOrEqual(2);
    expect(points.length).toBeLessThanOrEqual(3);
    expect(points.reduce((n, p) => n + p.samples, 0)).toBe(10);
    expect(points.some((p) => p.reachable === false)).toBe(true);
    expect((await app.inject({ url: `/api/project/devices/${id}/samples?bucket=1`, headers: headers(ownerSession) })).statusCode).toBe(400);
    const interfaces = await app.inject({ url: `/api/project/devices/${id}/interfaces`, headers: headers(ownerSession) });
    expect(interfaces.json().interfaces).toEqual({ "1": "up", "2": "down" });
    const detail = await app.inject({ url: `/api/project/devices/${id}`, headers: headers(ownerSession) });
    expect(detail.json().uptime_24h_pct).toBe(90);
    expect(detail.json().last_reachable).toBe(true);
  });

  it("agent ingest accepts samples only for the key's own devices", async () => {
    const created = await app.inject({ method: "POST", url: "/api/project/devices", headers: headers(ownerSession), payload: body });
    const id = created.json().id as string;
    const foreign = await prisma.device.create({
      data: { project_id: otherProjectId, name: "x", host: "10.9.9.9", type: "AP", snmp_secret_encrypted: "v1.aa.bb" },
    });
    const key = await createProjectApiKey(prisma, projectId, { name: "agent" });
    if (!key.ok) throw new Error(key.error);
    const auth = { authorization: `Bearer ${key.key.fullKey}`, "content-type": "application/json" };
    const ok = await app.inject({ method: "POST", url: "/ingest/device-samples", headers: auth, payload: { samples: [{ deviceId: id, reachable: true, latencyMs: 3 }] } });
    expect(ok.statusCode).toBe(204);
    expect(await prisma.deviceSample.count({ where: { device_id: id } })).toBe(1);
    expect((await prisma.device.findUniqueOrThrow({ where: { id } })).last_latency_ms).toBe(3);
    expect((await prisma.usageMonthly.findFirst({ where: { project_id: projectId } }))?.ingest_units).toBe(1);
    const rejected = await app.inject({ method: "POST", url: "/ingest/device-samples", headers: auth, payload: { samples: [{ deviceId: foreign.id, reachable: true }] } });
    expect(rejected.statusCode).toBe(404);
    expect(await prisma.deviceSample.count({ where: { device_id: foreign.id } })).toBe(0);
    expect((await app.inject({ method: "POST", url: "/ingest/device-samples", payload: { samples: [] } })).statusCode).toBe(401);
  });
});
