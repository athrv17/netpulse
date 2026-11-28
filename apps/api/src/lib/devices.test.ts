import { beforeAll, describe, expect, it } from "vitest";
import {
  assertDeviceHostAllowed,
  decryptDeviceSecret,
  deviceCreateSchema,
  devicePatchSchema,
  devicePublicView,
  encryptDeviceSecret,
  isValidDeviceHost,
} from "./devices.js";

beforeAll(() => {
  process.env.CHECKIN_ENCRYPTION_KEY = "a".repeat(64);
});

const base = { name: "core-sw-01", host: "10.0.0.1", type: "SWITCH" as const, community: "public" };

describe("deviceCreateSchema", () => {
  it("accepts a v2c device with defaults", () => {
    const parsed = deviceCreateSchema.parse(base);
    expect(parsed.snmpVersion).toBe("V2C");
    expect(parsed.snmpPort).toBe(161);
    expect(parsed.pollIntervalSeconds).toBe(30);
    expect(parsed.enabled).toBe(true);
  });

  it.each(["", "bad host", "-leading.example", "a..b", "x".repeat(254), "http://example.com"])("rejects host %j", (host) => {
    expect(deviceCreateSchema.safeParse({ ...base, host }).success).toBe(false);
  });

  it.each(["192.168.1.1", "2001:db8::1", "switch-1.lab.example.com", "localhost", "sw1"])("accepts host %j", (host) => {
    expect(isValidDeviceHost(host)).toBe(true);
  });

  it.each([0, 65536, 1.5])("rejects port %j", (snmpPort) => {
    expect(deviceCreateSchema.safeParse({ ...base, snmpPort }).success).toBe(false);
  });

  it.each([14, 3601])("rejects poll interval %j", (pollIntervalSeconds) => {
    expect(deviceCreateSchema.safeParse({ ...base, pollIntervalSeconds }).success).toBe(false);
  });

  it("requires a community for v1/v2c and v3 credentials for v3", () => {
    expect(deviceCreateSchema.safeParse({ ...base, community: undefined }).success).toBe(false);
    expect(deviceCreateSchema.safeParse({ ...base, snmpVersion: "V3" }).success).toBe(false);
    expect(
      deviceCreateSchema.safeParse({
        ...base,
        community: undefined,
        snmpVersion: "V3",
        v3: { user: "monitor", level: "noAuthNoPriv" },
      }).success
    ).toBe(true);
  });

  it("requires auth fields above noAuthNoPriv and priv fields for authPriv", () => {
    const v3 = (extra: Record<string, unknown>) =>
      deviceCreateSchema.safeParse({ ...base, community: undefined, snmpVersion: "V3", v3: { user: "u", ...extra } }).success;
    expect(v3({ level: "authNoPriv" })).toBe(false);
    expect(v3({ level: "authNoPriv", authProtocol: "sha", authKey: "longenoughkey" })).toBe(true);
    expect(v3({ level: "authPriv", authProtocol: "sha", authKey: "longenoughkey" })).toBe(false);
    expect(v3({ level: "authPriv", authProtocol: "sha", authKey: "longenoughkey", privProtocol: "aes", privKey: "longenoughkey" })).toBe(true);
  });
});

describe("devicePatchSchema", () => {
  it("rejects an empty patch and mixed credentials", () => {
    expect(devicePatchSchema.safeParse({}).success).toBe(false);
    expect(devicePatchSchema.safeParse({ community: "x", v3: { user: "u", level: "noAuthNoPriv" } }).success).toBe(false);
    expect(devicePatchSchema.safeParse({ enabled: false }).success).toBe(true);
  });
});

describe("device secrets", () => {
  it("round-trips a community string and a v3 credential set", () => {
    const community = encryptDeviceSecret({ snmpVersion: "V2C", community: "s3cret" });
    expect(community.startsWith("v1.")).toBe(true);
    expect(community).not.toContain("s3cret");
    expect(decryptDeviceSecret(community)).toEqual({ kind: "community", community: "s3cret" });
    const v3 = encryptDeviceSecret({
      snmpVersion: "V3",
      v3: { user: "monitor", level: "authPriv", authProtocol: "sha256", authKey: "authauthauth", privProtocol: "aes", privKey: "privprivpriv" },
    });
    expect(decryptDeviceSecret(v3)).toMatchObject({ kind: "v3", user: "monitor", privKey: "privprivpriv" });
  });
});

describe("devicePublicView", () => {
  it("never exposes the encrypted secret or lease columns", () => {
    const now = new Date("2026-11-28T10:00:00Z");
    const view = devicePublicView({
      id: "d1",
      project_id: "p1",
      name: "sw",
      host: "10.0.0.1",
      snmp_version: "V2C",
      snmp_port: 161,
      snmp_secret_encrypted: "v1.abc.def",
      type: "SWITCH",
      enabled: true,
      poll_interval_seconds: 30,
      latency_tcp_port: null,
      next_poll_at: now,
      lease_owner: "worker-1",
      lease_expires_at: now,
      last_sample_at: now,
      last_reachable: true,
      last_latency_ms: 2.5,
      last_error: null,
      created_at: now,
      updated_at: now,
      deleted_at: null,
    });
    expect(view).not.toHaveProperty("snmp_secret_encrypted");
    expect(view).not.toHaveProperty("lease_owner");
    expect(view).not.toHaveProperty("project_id");
    expect(view.last_sample_at).toBe("2026-11-28T10:00:00.000Z");
  });
});

describe("assertDeviceHostAllowed", () => {
  const strict = { NODE_ENV: "production" } as NodeJS.ProcessEnv;
  it("allows anything when private targets are permitted", async () => {
    expect(await assertDeviceHostAllowed("127.0.0.1", { NETPULSE_ALLOW_PRIVATE_TARGETS: "true" } as NodeJS.ProcessEnv)).toEqual({ ok: true });
    expect(await assertDeviceHostAllowed("127.0.0.1", {} as NodeJS.ProcessEnv)).toEqual({ ok: true });
  });
  it("blocks loopback and link-local literals in production", async () => {
    for (const host of ["127.0.0.1", "::1", "169.254.10.10", "0.0.0.0"]) {
      expect((await assertDeviceHostAllowed(host, strict)).ok).toBe(false);
    }
    expect((await assertDeviceHostAllowed("10.1.2.3", strict)).ok).toBe(true);
  });
  it("resolves hostnames and blocks ones that point at loopback", async () => {
    expect(await assertDeviceHostAllowed("evil.example", strict, async () => ["127.0.0.1"])).toMatchObject({ ok: false });
    expect(await assertDeviceHostAllowed("sw.example", strict, async () => ["10.0.0.9"])).toEqual({ ok: true });
    expect(await assertDeviceHostAllowed("nx.example", strict, async () => { throw new Error("ENOTFOUND"); })).toMatchObject({ ok: false, error: "host could not be resolved" });
  });
});
