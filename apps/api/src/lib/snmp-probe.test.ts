import { describe, expect, it, vi } from "vitest";
import snmp from "net-snmp";
import { mapSnmpVarbinds, MAX_INTERFACES, OID_IF_OPER_STATUS, OID_SYS_UPTIME, probeSnmp } from "./snmp-probe.js";

const upVarbind = (value: number | bigint) => ({ oid: OID_SYS_UPTIME, type: snmp.ObjectType.TimeTicks, value });
const ifVarbind = (index: number, value: number) => ({ oid: `${OID_IF_OPER_STATUS}.${index}`, type: snmp.ObjectType.Integer, value });

describe("mapSnmpVarbinds", () => {
  it("converts TimeTicks to whole seconds and labels interface states", () => {
    const mapped = mapSnmpVarbinds(upVarbind(123_456), [ifVarbind(1, 1), ifVarbind(2, 2), ifVarbind(3, 7), ifVarbind(4, 42)]);
    expect(mapped.uptimeSeconds).toBe(1234);
    expect(mapped.ifOperStatus).toEqual({ "1": "up", "2": "down", "3": "lowerLayerDown", "4": "unknown(42)" });
  });

  it("handles bigint ticks, error varbinds and missing data", () => {
    expect(mapSnmpVarbinds(upVarbind(200n), []).uptimeSeconds).toBe(2);
    const noSuch = { oid: OID_SYS_UPTIME, type: snmp.ObjectType.NoSuchObject, value: null };
    const mapped = mapSnmpVarbinds(noSuch as never, [{ oid: `${OID_IF_OPER_STATUS}.9`, type: snmp.ObjectType.NoSuchInstance, value: null } as never]);
    expect(mapped.uptimeSeconds).toBeNull();
    expect(mapped.ifOperStatus).toBeNull();
    expect(mapSnmpVarbinds(undefined, []).uptimeSeconds).toBeNull();
  });

  it("caps the number of interfaces", () => {
    const many = Array.from({ length: MAX_INTERFACES + 50 }, (_, i) => ifVarbind(i + 1, 1));
    expect(Object.keys(mapSnmpVarbinds(undefined, many).ifOperStatus ?? {})).toHaveLength(MAX_INTERFACES);
  });
});

function fakeSession(opts: { getError?: Error; getVarbinds?: unknown[]; subtree?: unknown[]; subtreeError?: Error }) {
  const close = vi.fn();
  return {
    close,
    session: {
      close,
      get: (_oids: string[], cb: (err: Error | null, vbs?: unknown[]) => void) => {
        setImmediate(() => (opts.getError ? cb(opts.getError) : cb(null, opts.getVarbinds ?? [])));
      },
      subtree: (_oid: string, _max: number, feed: (vbs: unknown[]) => void, done: (err: Error | null) => void) => {
        setImmediate(() => {
          if (opts.subtree) feed(opts.subtree);
          done(opts.subtreeError ?? null);
        });
      },
    } as never,
  };
}

const target = { host: "10.0.0.1", port: 161, version: "V2C" as const, secret: { kind: "community" as const, community: "public" } };

describe("probeSnmp", () => {
  it("returns mapped values and always closes the session", async () => {
    const fake = fakeSession({ getVarbinds: [upVarbind(500)], subtree: [ifVarbind(1, 1)] });
    const result = await probeSnmp(target, { timeoutMs: 100 }, () => fake.session);
    expect(result).toEqual({ uptimeSeconds: 5, ifOperStatus: { "1": "up" }, error: null });
    expect(fake.close).toHaveBeenCalledTimes(1);
  });

  it("reports a timeout as error text without throwing", async () => {
    const fake = fakeSession({ getError: Object.assign(new Error("Request timed out"), { name: "RequestTimedOutError" }) });
    const result = await probeSnmp(target, { timeoutMs: 100 }, () => fake.session);
    expect(result.uptimeSeconds).toBeNull();
    expect(result.error).toContain("timed out");
    expect(fake.close).toHaveBeenCalledTimes(1);
  });

  it("keeps uptime when only the interface walk fails", async () => {
    const fake = fakeSession({ getVarbinds: [upVarbind(100)], subtreeError: new Error("walk failed") });
    const result = await probeSnmp(target, { timeoutMs: 100 }, () => fake.session);
    expect(result).toEqual({ uptimeSeconds: 1, ifOperStatus: null, error: null });
  });

  it("surfaces a credential mismatch from session creation", async () => {
    const result = await probeSnmp({ ...target, version: "V3" }, { timeoutMs: 100 });
    expect(result.error).toContain("no v3 credentials");
  });
});
