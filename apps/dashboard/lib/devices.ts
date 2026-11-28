import { z } from "zod";

/** Mirrors apps/api/src/lib/devices.ts. */
export const DEVICE_TYPES = ["SWITCH", "AP", "SERVER"] as const;
export const SNMP_VERSIONS = ["V1", "V2C", "V3"] as const;
export const SNMP_V3_LEVELS = ["noAuthNoPriv", "authNoPriv", "authPriv"] as const;
export const SNMP_AUTH_PROTOCOLS = ["md5", "sha", "sha224", "sha256", "sha384", "sha512"] as const;
export const SNMP_PRIV_PROTOCOLS = ["des", "aes", "aes256b", "aes256r"] as const;

export type DeviceType = (typeof DEVICE_TYPES)[number];
export type SnmpVersion = (typeof SNMP_VERSIONS)[number];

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

export type DeviceSamplePoint = {
  ts: string;
  reachable: boolean;
  latency_ms: number | null;
  packet_loss_pct: number | null;
  samples: number;
};

export type DevicesResponse = {
  devices: DevicePublic[];
  canEdit: boolean;
  poller: "ok" | "unavailable";
  limit: number | null;
};

export function deviceTypeLabel(type: DeviceType): string {
  switch (type) {
    case "SWITCH":
      return "Switch";
    case "AP":
      return "Access point";
    case "SERVER":
      return "Server";
    default: {
      const _exhaustive: never = type;
      return _exhaustive;
    }
  }
}

export type DeviceStatus = "up" | "down" | "pending" | "disabled";

export function deviceStatus(device: Pick<DevicePublic, "enabled" | "last_reachable">): DeviceStatus {
  if (!device.enabled) return "disabled";
  if (device.last_reachable === null) return "pending";
  return device.last_reachable ? "up" : "down";
}

export function formatLatency(ms: number | null): string {
  if (ms === null) return "—";
  return ms < 10 ? `${ms.toFixed(1)} ms` : `${Math.round(ms)} ms`;
}

/** Form draft: strings so inputs stay controlled; the secret fields are write-only. */
export type DeviceFormDraft = {
  name: string;
  host: string;
  type: DeviceType;
  snmpVersion: SnmpVersion;
  snmpPort: string;
  pollIntervalSeconds: string;
  latencyTcpPort: string;
  enabled: boolean;
  community: string;
  v3User: string;
  v3Level: (typeof SNMP_V3_LEVELS)[number];
  v3AuthProtocol: (typeof SNMP_AUTH_PROTOCOLS)[number];
  v3AuthKey: string;
  v3PrivProtocol: (typeof SNMP_PRIV_PROTOCOLS)[number];
  v3PrivKey: string;
};

export const emptyDeviceDraft: DeviceFormDraft = {
  name: "",
  host: "",
  type: "SWITCH",
  snmpVersion: "V2C",
  snmpPort: "161",
  pollIntervalSeconds: "30",
  latencyTcpPort: "",
  enabled: true,
  community: "",
  v3User: "",
  v3Level: "authPriv",
  v3AuthProtocol: "sha",
  v3AuthKey: "",
  v3PrivProtocol: "aes",
  v3PrivKey: "",
};

export function draftFromDevice(device: DevicePublic): DeviceFormDraft {
  return {
    ...emptyDeviceDraft,
    name: device.name,
    host: device.host,
    type: device.type,
    snmpVersion: device.snmp_version,
    snmpPort: String(device.snmp_port),
    pollIntervalSeconds: String(device.poll_interval_seconds),
    latencyTcpPort: device.latency_tcp_port === null ? "" : String(device.latency_tcp_port),
    enabled: device.enabled,
  };
}

const port = z.coerce.number().int().min(1).max(65535);

const v3Schema = z
  .object({
    user: z.string().trim().min(1, "SNMP v3 user is required").max(64),
    level: z.enum(SNMP_V3_LEVELS),
    authProtocol: z.enum(SNMP_AUTH_PROTOCOLS).optional(),
    authKey: z.string().min(8, "Auth key must be at least 8 characters").max(256).optional(),
    privProtocol: z.enum(SNMP_PRIV_PROTOCOLS).optional(),
    privKey: z.string().min(8, "Priv key must be at least 8 characters").max(256).optional(),
  })
  .superRefine((v, ctx) => {
    if (v.level !== "noAuthNoPriv" && (!v.authProtocol || !v.authKey)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Auth protocol and key are required" });
    if (v.level === "authPriv" && (!v.privProtocol || !v.privKey)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Priv protocol and key are required" });
  });

export type DevicePayload = {
  name: string;
  host: string;
  type: DeviceType;
  snmpVersion: SnmpVersion;
  snmpPort: number;
  pollIntervalSeconds: number;
  latencyTcpPort: number | null;
  enabled: boolean;
  community?: string;
  v3?: z.infer<typeof v3Schema>;
};

/**
 * Convert a form draft into the API payload. When editing, blank secret fields mean
 * "keep the stored credentials" and are omitted.
 */
export function buildDevicePayload(draft: DeviceFormDraft, mode: "create" | "edit"): { ok: true; payload: DevicePayload } | { ok: false; error: string } {
  const base = z
    .object({
      name: z.string().trim().min(1, "Name is required").max(120),
      host: z.string().trim().min(1, "Host is required").max(253),
      type: z.enum(DEVICE_TYPES),
      snmpVersion: z.enum(SNMP_VERSIONS),
      snmpPort: port,
      pollIntervalSeconds: z.coerce.number().int().min(15, "Poll interval must be at least 15 seconds").max(3600),
      latencyTcpPort: z.union([z.literal(""), port]),
      enabled: z.boolean(),
    })
    .safeParse(draft);
  if (!base.success) return { ok: false, error: base.error.issues[0]?.message ?? "Invalid device" };
  const payload: DevicePayload = {
    ...base.data,
    latencyTcpPort: base.data.latencyTcpPort === "" ? null : base.data.latencyTcpPort,
  };
  if (draft.snmpVersion === "V3") {
    const touched = draft.v3User || draft.v3AuthKey || draft.v3PrivKey;
    if (mode === "create" || touched) {
      const v3 = v3Schema.safeParse({
        user: draft.v3User,
        level: draft.v3Level,
        ...(draft.v3Level !== "noAuthNoPriv" ? { authProtocol: draft.v3AuthProtocol, authKey: draft.v3AuthKey || undefined } : {}),
        ...(draft.v3Level === "authPriv" ? { privProtocol: draft.v3PrivProtocol, privKey: draft.v3PrivKey || undefined } : {}),
      });
      if (!v3.success) return { ok: false, error: v3.error.issues[0]?.message ?? "Invalid SNMP v3 credentials" };
      payload.v3 = v3.data;
    }
  } else if (mode === "create" || draft.community) {
    if (!draft.community) return { ok: false, error: "Community string is required" };
    payload.community = draft.community;
  }
  return { ok: true, payload };
}
