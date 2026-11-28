import { isIP } from "node:net";
import { lookup } from "node:dns/promises";
import type { Device, DeviceType, PrismaClient, SnmpVersion } from "@prisma/client";
import { z } from "zod";
import { decryptSecret, encryptSecret } from "./checkin-secrets.js";

export const DEVICE_TYPES = ["SWITCH", "AP", "SERVER"] as const;
export const SNMP_VERSIONS = ["V1", "V2C", "V3"] as const;
export const SNMP_V3_LEVELS = ["noAuthNoPriv", "authNoPriv", "authPriv"] as const;
export const SNMP_AUTH_PROTOCOLS = ["md5", "sha", "sha224", "sha256", "sha384", "sha512"] as const;
export const SNMP_PRIV_PROTOCOLS = ["des", "aes", "aes256b", "aes256r"] as const;

export const MIN_POLL_INTERVAL_SECONDS = 15;
export const MAX_POLL_INTERVAL_SECONDS = 3600;

/** Default TCP port for the latency probe when the device has none configured. */
export const DEFAULT_LATENCY_TCP_PORT: Record<DeviceType, number> = {
  SWITCH: 22,
  AP: 80,
  SERVER: 22,
};

// RFC 1123 hostname: labels of 1-63 alphanumerics/hyphens, not starting or ending with a hyphen.
const HOSTNAME_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.?$/i;

export function isValidDeviceHost(host: string): boolean {
  if (isIP(host) !== 0) return true;
  return HOSTNAME_RE.test(host);
}

const hostSchema = z
  .string()
  .trim()
  .min(1)
  .max(253)
  .refine(isValidDeviceHost, { message: "host must be an IP address or hostname" });

export const snmpV3Schema = z
  .object({
    user: z.string().trim().min(1).max(64),
    level: z.enum(SNMP_V3_LEVELS),
    authProtocol: z.enum(SNMP_AUTH_PROTOCOLS).optional(),
    authKey: z.string().min(8).max(256).optional(),
    privProtocol: z.enum(SNMP_PRIV_PROTOCOLS).optional(),
    privKey: z.string().min(8).max(256).optional(),
  })
  .superRefine((v, ctx) => {
    if (v.level !== "noAuthNoPriv" && (!v.authProtocol || !v.authKey)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "authProtocol and authKey are required for this security level" });
    }
    if (v.level === "authPriv" && (!v.privProtocol || !v.privKey)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "privProtocol and privKey are required for authPriv" });
    }
  });

export type SnmpV3Credentials = z.infer<typeof snmpV3Schema>;

const baseFields = {
  name: z.string().trim().min(1).max(120),
  host: hostSchema,
  type: z.enum(DEVICE_TYPES),
  snmpVersion: z.enum(SNMP_VERSIONS).default("V2C"),
  snmpPort: z.number().int().min(1).max(65535).default(161),
  community: z.string().min(1).max(128).optional(),
  v3: snmpV3Schema.optional(),
  pollIntervalSeconds: z.number().int().min(MIN_POLL_INTERVAL_SECONDS).max(MAX_POLL_INTERVAL_SECONDS).default(30),
  latencyTcpPort: z.number().int().min(1).max(65535).nullable().optional(),
  enabled: z.boolean().default(true),
};

function credentialsMatchVersion(v: { snmpVersion?: SnmpVersion; community?: string; v3?: SnmpV3Credentials }, requireSecret: boolean) {
  if (v.snmpVersion === "V3") return requireSecret ? v.v3 !== undefined : v.community === undefined;
  if (v.snmpVersion === undefined) return true;
  return requireSecret ? v.community !== undefined : v.v3 === undefined;
}

export const deviceCreateSchema = z
  .object(baseFields)
  .refine((v) => credentialsMatchVersion(v, true), {
    message: "community is required for SNMP v1/v2c; v3 credentials are required for SNMP v3",
  });

export const devicePatchSchema = z
  .object({
    name: baseFields.name.optional(),
    host: hostSchema.optional(),
    type: z.enum(DEVICE_TYPES).optional(),
    snmpVersion: z.enum(SNMP_VERSIONS).optional(),
    snmpPort: z.number().int().min(1).max(65535).optional(),
    community: z.string().min(1).max(128).optional(),
    v3: snmpV3Schema.optional(),
    pollIntervalSeconds: z.number().int().min(MIN_POLL_INTERVAL_SECONDS).max(MAX_POLL_INTERVAL_SECONDS).optional(),
    latencyTcpPort: z.number().int().min(1).max(65535).nullable().optional(),
    enabled: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: "Empty patch" })
  .refine((v) => !(v.community !== undefined && v.v3 !== undefined), { message: "Send either community or v3, not both" });

export type DeviceCreateInput = z.infer<typeof deviceCreateSchema>;
export type DevicePatchInput = z.infer<typeof devicePatchSchema>;

/** Row shape returned to the dashboard. Never includes the encrypted secret or lease columns. */
export type DevicePublic = {
  id: string;
  name: string;
  host: string;
  type: DeviceType;
  snmp_version: SnmpVersion;
  snmp_port: number;
  enabled: boolean;
  poll_interval_seconds: number;
  latency_tcp_port: number | null;
  next_poll_at: string | null;
  last_sample_at: string | null;
  last_reachable: boolean | null;
  last_latency_ms: number | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
};

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export function devicePublicView(row: Device): DevicePublic {
  return {
    id: row.id,
    name: row.name,
    host: row.host,
    type: row.type,
    snmp_version: row.snmp_version,
    snmp_port: row.snmp_port,
    enabled: row.enabled,
    poll_interval_seconds: row.poll_interval_seconds,
    latency_tcp_port: row.latency_tcp_port,
    next_poll_at: iso(row.next_poll_at),
    last_sample_at: iso(row.last_sample_at),
    last_reachable: row.last_reachable,
    last_latency_ms: row.last_latency_ms,
    last_error: row.last_error,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

export type DeviceSecret = { kind: "community"; community: string } | ({ kind: "v3" } & SnmpV3Credentials);

export function encryptDeviceSecret(input: { snmpVersion: SnmpVersion; community?: string; v3?: SnmpV3Credentials }): string {
  const secret: DeviceSecret =
    input.snmpVersion === "V3"
      ? { kind: "v3", ...(input.v3 as SnmpV3Credentials) }
      : { kind: "community", community: input.community as string };
  return encryptSecret(JSON.stringify(secret));
}

export function decryptDeviceSecret(encrypted: string): DeviceSecret {
  const parsed = JSON.parse(decryptSecret(encrypted)) as DeviceSecret;
  if (parsed.kind !== "community" && parsed.kind !== "v3") throw new Error("Unknown device secret kind");
  return parsed;
}

/** Blocks loopback / link-local / unspecified targets unless explicitly allowed (SSRF guard for the poller). */
export function allowPrivateTargets(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.NETPULSE_ALLOW_PRIVATE_TARGETS;
  if (raw === undefined || raw === "") return env.NODE_ENV !== "production";
  return raw === "true";
}

function isBlockedAddress(address: string): boolean {
  if (address === "0.0.0.0" || address === "::" || address === "::1") return true;
  if (address.startsWith("127.") || address.startsWith("169.254.")) return true;
  const lower = address.toLowerCase();
  if (lower.startsWith("fe80:") || lower.startsWith("::ffff:127.") || lower.startsWith("::ffff:169.254.")) return true;
  return false;
}

export async function assertDeviceHostAllowed(
  host: string,
  env: NodeJS.ProcessEnv = process.env,
  resolve: (host: string) => Promise<string[]> = async (h) => (await lookup(h, { all: true })).map((a) => a.address)
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (allowPrivateTargets(env)) return { ok: true };
  let addresses: string[];
  if (isIP(host) !== 0) addresses = [host];
  else {
    try {
      addresses = await resolve(host);
    } catch {
      return { ok: false, error: "host could not be resolved" };
    }
  }
  if (addresses.length === 0) return { ok: false, error: "host could not be resolved" };
  if (addresses.some(isBlockedAddress)) return { ok: false, error: "loopback and link-local targets are not allowed" };
  return { ok: true };
}

export type DeviceDb = Pick<PrismaClient, "device" | "$transaction" | "$queryRaw">;

export async function listDevices(prisma: Pick<PrismaClient, "device">, projectId: string): Promise<DevicePublic[]> {
  const rows = await prisma.device.findMany({
    where: { project_id: projectId, deleted_at: null },
    orderBy: [{ name: "asc" }, { created_at: "asc" }],
  });
  return rows.map(devicePublicView);
}

export async function findDevice(prisma: Pick<PrismaClient, "device">, projectId: string, id: string): Promise<Device | null> {
  return prisma.device.findFirst({ where: { id, project_id: projectId, deleted_at: null } });
}

export type CreateDeviceResult =
  | { ok: true; device: DevicePublic }
  | { ok: false; status: 400 | 404 | 409; error: string };

export async function createDevice(
  prisma: DeviceDb,
  projectId: string,
  input: DeviceCreateInput,
  maxDevices: number
): Promise<CreateDeviceResult> {
  const hostCheck = await assertDeviceHostAllowed(input.host);
  if (!hostCheck.ok) return { ok: false, status: 400, error: hostCheck.error };
  const now = new Date();
  const created = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Project" WHERE id = ${projectId} FOR UPDATE`;
    const count = await tx.device.count({ where: { project_id: projectId, deleted_at: null } });
    if (count >= maxDevices) return "limit" as const;
    const duplicate = await tx.device.findFirst({
      where: { project_id: projectId, host: input.host, snmp_port: input.snmpPort, deleted_at: null },
      select: { id: true },
    });
    if (duplicate) return "duplicate" as const;
    // A soft-deleted twin still occupies the unique key; hard-delete it so the host can be re-added.
    await tx.device.deleteMany({ where: { project_id: projectId, host: input.host, snmp_port: input.snmpPort, deleted_at: { not: null } } });
    return tx.device.create({
      data: {
        project_id: projectId,
        name: input.name,
        host: input.host,
        type: input.type,
        snmp_version: input.snmpVersion,
        snmp_port: input.snmpPort,
        snmp_secret_encrypted: encryptDeviceSecret(input),
        poll_interval_seconds: input.pollIntervalSeconds,
        latency_tcp_port: input.latencyTcpPort ?? null,
        enabled: input.enabled,
        next_poll_at: input.enabled ? now : null,
      },
    });
  });
  if (created === "limit") return { ok: false, status: 409, error: "Device plan limit reached" };
  if (created === "duplicate") return { ok: false, status: 409, error: "A device with this host and port already exists" };
  return { ok: true, device: devicePublicView(created) };
}

export type UpdateDeviceResult =
  | { ok: true; device: DevicePublic }
  | { ok: false; status: 400 | 404 | 409; error: string };

export async function updateDevice(
  prisma: DeviceDb,
  projectId: string,
  id: string,
  patch: DevicePatchInput
): Promise<UpdateDeviceResult> {
  if (patch.host !== undefined) {
    const hostCheck = await assertDeviceHostAllowed(patch.host);
    if (!hostCheck.ok) return { ok: false, status: 400, error: hostCheck.error };
  }
  const result = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Device" WHERE id = ${id} FOR UPDATE`;
    const existing = await tx.device.findFirst({ where: { id, project_id: projectId, deleted_at: null } });
    if (!existing) return "missing" as const;
    const snmpVersion = patch.snmpVersion ?? existing.snmp_version;
    let secret: string | undefined;
    if (patch.community !== undefined || patch.v3 !== undefined) {
      if (snmpVersion === "V3" && !patch.v3) return "credentials" as const;
      if (snmpVersion !== "V3" && !patch.community) return "credentials" as const;
      secret = encryptDeviceSecret({ snmpVersion, community: patch.community, v3: patch.v3 });
    } else if (patch.snmpVersion !== undefined) {
      const current = decryptDeviceSecret(existing.snmp_secret_encrypted);
      const switchingFamily = (snmpVersion === "V3") !== (current.kind === "v3");
      if (switchingFamily) return "credentials" as const;
    }
    const host = patch.host ?? existing.host;
    const port = patch.snmpPort ?? existing.snmp_port;
    if (host !== existing.host || port !== existing.snmp_port) {
      const duplicate = await tx.device.findFirst({
        where: { project_id: projectId, host, snmp_port: port, deleted_at: null, id: { not: id } },
        select: { id: true },
      });
      if (duplicate) return "duplicate" as const;
      await tx.device.deleteMany({ where: { project_id: projectId, host, snmp_port: port, deleted_at: { not: null } } });
    }
    const enabled = patch.enabled ?? existing.enabled;
    return tx.device.update({
      where: { id },
      data: {
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        host,
        snmp_port: port,
        ...(patch.type !== undefined ? { type: patch.type } : {}),
        snmp_version: snmpVersion,
        ...(secret !== undefined ? { snmp_secret_encrypted: secret } : {}),
        ...(patch.pollIntervalSeconds !== undefined ? { poll_interval_seconds: patch.pollIntervalSeconds } : {}),
        ...(patch.latencyTcpPort !== undefined ? { latency_tcp_port: patch.latencyTcpPort } : {}),
        enabled,
        // Re-enabling or changing the target polls immediately; disabling parks the row and drops any lease.
        ...(enabled && (!existing.enabled || host !== existing.host || port !== existing.snmp_port) ? { next_poll_at: new Date() } : {}),
        ...(!enabled ? { next_poll_at: null, lease_owner: null, lease_expires_at: null } : {}),
      },
    });
  });
  if (result === "missing") return { ok: false, status: 404, error: "Device not found" };
  if (result === "credentials") return { ok: false, status: 400, error: "Credentials matching the SNMP version are required" };
  if (result === "duplicate") return { ok: false, status: 409, error: "A device with this host and port already exists" };
  return { ok: true, device: devicePublicView(result) };
}

export async function softDeleteDevice(prisma: Pick<PrismaClient, "device">, projectId: string, id: string): Promise<boolean> {
  const result = await prisma.device.updateMany({
    where: { id, project_id: projectId, deleted_at: null },
    data: { deleted_at: new Date(), enabled: false, next_poll_at: null, lease_owner: null, lease_expires_at: null },
  });
  return result.count === 1;
}

export async function requestPollNow(prisma: Pick<PrismaClient, "device">, projectId: string, id: string): Promise<boolean> {
  const result = await prisma.device.updateMany({
    where: { id, project_id: projectId, deleted_at: null, enabled: true },
    data: { next_poll_at: new Date() },
  });
  return result.count === 1;
}
