import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Device } from "@prisma/client";
import { encryptDeviceSecret } from "./devices.js";
import { claimDueDevices, pollDevice, pollerIsStale, releaseDevice, resolvePollerConfig, runPollerTick, type PollDeps } from "./device-poller.js";

beforeAll(() => {
  process.env.CHECKIN_ENCRYPTION_KEY = "b".repeat(64);
});

const NOW = new Date("2026-11-28T10:00:00.000Z");

function device(overrides: Partial<Device> = {}): Device {
  return {
    id: "d1",
    project_id: "p1",
    name: "sw",
    host: "10.0.0.1",
    snmp_version: "V2C",
    snmp_port: 161,
    snmp_secret_encrypted: encryptDeviceSecret({ snmpVersion: "V2C", community: "public" }),
    type: "SWITCH",
    enabled: true,
    poll_interval_seconds: 30,
    latency_tcp_port: null,
    next_poll_at: NOW,
    lease_owner: null,
    lease_expires_at: null,
    last_sample_at: null,
    last_reachable: null,
    last_latency_ms: null,
    last_error: null,
    created_at: NOW,
    updated_at: NOW,
    deleted_at: null,
    ...overrides,
  };
}

/** Minimal in-memory Device table honouring the claim/lease semantics of the raw SQL. */
function fakeDb(devices: Device[]) {
  const rows = new Map(devices.map((d) => [d.id, { ...d }]));
  const samples: unknown[] = [];
  const heartbeat: { last_ok_at: Date | null } = { last_ok_at: null };
  const db = {
    $queryRaw: vi.fn(async (query: { values: unknown[] }) => {
      const now = query.values[0] as Date;
      const limit = query.values[2] as number;
      return [...rows.values()]
        .filter((d) => d.enabled && !d.deleted_at && d.next_poll_at && d.next_poll_at <= now && (!d.lease_expires_at || d.lease_expires_at < now))
        .sort((a, b) => a.next_poll_at!.getTime() - b.next_poll_at!.getTime())
        .slice(0, limit)
        .map((d) => ({ id: d.id }));
    }),
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(db)),
    device: {
      updateMany: vi.fn(async ({ where, data }: { where: { id?: string | { in: string[] }; lease_owner?: string }; data: Partial<Device> }) => {
        let count = 0;
        for (const d of rows.values()) {
          const idOk = typeof where.id === "string" ? d.id === where.id : where.id ? where.id.in.includes(d.id) : true;
          const leaseOk = where.lease_owner === undefined || d.lease_owner === where.lease_owner;
          if (idOk && leaseOk) {
            Object.assign(d, data);
            count++;
          }
        }
        return { count };
      }),
      findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) => where.id.in.map((id) => rows.get(id)!)),
    },
    deviceSample: {
      createMany: vi.fn(async ({ data }: { data: unknown[] }) => {
        samples.push(...data);
        return { count: data.length };
      }),
    },
    scheduledJobHeartbeat: {
      upsert: vi.fn(async ({ create }: { create: { last_ok_at: Date } }) => {
        heartbeat.last_ok_at = create.last_ok_at;
      }),
    },
  };
  return { db, rows, samples, heartbeat };
}

const okDeps: PollDeps = {
  probeSnmp: vi.fn(async () => ({ uptimeSeconds: 100, ifOperStatus: { "1": "up" }, error: null })),
  probeLatency: vi.fn(async () => ({ reachable: true, latencyMs: 2.5, packetLossPct: 0, error: null })),
};

const config = { ...resolvePollerConfig({} as NodeJS.ProcessEnv), concurrency: 2 };

describe("claimDueDevices", () => {
  it("claims only due, unleased devices and sets the lease", async () => {
    const later = new Date(NOW.getTime() + 60_000);
    const { db, rows } = fakeDb([
      device({ id: "due" }),
      device({ id: "future", next_poll_at: later }),
      device({ id: "leased", lease_owner: "other", lease_expires_at: later }),
      device({ id: "expired-lease", lease_owner: "crashed", lease_expires_at: new Date(NOW.getTime() - 1) }),
      device({ id: "disabled", enabled: false }),
    ]);
    const claimed = await claimDueDevices(db as never, { workerId: "w1", now: NOW, batch: 10, leaseMs: 20_000 });
    expect(claimed.map((d) => d.id).sort()).toEqual(["due", "expired-lease"]);
    expect(rows.get("due")!.lease_owner).toBe("w1");
    expect(rows.get("due")!.lease_expires_at).toEqual(new Date(NOW.getTime() + 20_000));
    expect(rows.get("leased")!.lease_owner).toBe("other");
  });
});

describe("releaseDevice", () => {
  it("advances next_poll_at by the interval and clears the lease only for the owner", async () => {
    const { db, rows } = fakeDb([device({ id: "d1", lease_owner: "w1", lease_expires_at: NOW })]);
    expect(await releaseDevice(db as never, { id: "d1", poll_interval_seconds: 45 }, "w2", NOW)).toBe(false);
    expect(await releaseDevice(db as never, { id: "d1", poll_interval_seconds: 45 }, "w1", NOW)).toBe(true);
    expect(rows.get("d1")!.next_poll_at).toEqual(new Date(NOW.getTime() + 45_000));
    expect(rows.get("d1")!.lease_owner).toBeNull();
  });
});

describe("pollDevice", () => {
  it("merges SNMP and latency results into one reachable sample", async () => {
    const sample = await pollDevice(device(), config, okDeps, NOW);
    expect(sample).toEqual({ deviceId: "d1", ts: NOW, reachable: true, uptimeSeconds: 100, ifOperStatus: { "1": "up" }, latencyMs: 2.5, packetLossPct: 0, error: null });
    expect(okDeps.probeLatency).toHaveBeenLastCalledWith("10.0.0.1", expect.objectContaining({ tcpPort: 22 }));
  });

  it("uses the device latency port and type default", async () => {
    await pollDevice(device({ type: "AP" }), config, okDeps, NOW);
    expect(okDeps.probeLatency).toHaveBeenLastCalledWith("10.0.0.1", expect.objectContaining({ tcpPort: 80 }));
    await pollDevice(device({ latency_tcp_port: 8443 }), config, okDeps, NOW);
    expect(okDeps.probeLatency).toHaveBeenLastCalledWith("10.0.0.1", expect.objectContaining({ tcpPort: 8443 }));
  });

  it("is unreachable only when both probes fail, and records both errors", async () => {
    const deps: PollDeps = {
      probeSnmp: async () => ({ uptimeSeconds: null, ifOperStatus: null, error: "RequestTimedOutError: timeout" }),
      probeLatency: async () => ({ reachable: false, latencyMs: null, packetLossPct: 100, error: "tcp connect timed out" }),
    };
    const sample = await pollDevice(device(), config, deps, NOW);
    expect(sample.reachable).toBe(false);
    expect(sample.error).toBe("snmp: RequestTimedOutError: timeout; latency: tcp connect timed out");
    const snmpOnly = await pollDevice(device(), { ...config }, { ...deps, probeSnmp: okDeps.probeSnmp }, NOW);
    expect(snmpOnly.reachable).toBe(true);
    expect(snmpOnly.error).toBe("latency: tcp connect timed out");
  });

  it("survives a probe that throws", async () => {
    const deps: PollDeps = {
      probeSnmp: async () => { throw new Error("boom"); },
      probeLatency: okDeps.probeLatency,
    };
    const sample = await pollDevice(device(), config, deps, NOW);
    expect(sample.reachable).toBe(true);
    expect(sample.error).toContain("boom");
  });

  it("flags undecryptable credentials without probing", async () => {
    const sample = await pollDevice(device({ snmp_secret_encrypted: "v1.zz.garbage" }), config, okDeps, NOW);
    expect(sample.reachable).toBe(false);
    expect(sample.error).toMatch(/^credentials:/);
  });
});

describe("runPollerTick", () => {
  it("claims, polls with bounded concurrency, inserts, releases and writes a heartbeat", async () => {
    const { db, rows, samples, heartbeat } = fakeDb([device({ id: "a" }), device({ id: "b" }), device({ id: "c" })]);
    let inFlight = 0;
    let maxInFlight = 0;
    const deps: PollDeps = {
      probeSnmp: async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
        return { uptimeSeconds: 1, ifOperStatus: null, error: null };
      },
      probeLatency: okDeps.probeLatency,
    };
    const result = await runPollerTick(db as never, config, "w1", deps, NOW);
    expect(result.claimed).toBe(3);
    expect(result.inserted).toBe(3);
    expect(result.unreachable).toBe(0);
    expect(maxInFlight).toBeLessThanOrEqual(2);
    expect(samples).toHaveLength(3);
    for (const id of ["a", "b", "c"]) {
      expect(rows.get(id)!.lease_owner).toBeNull();
      expect(rows.get(id)!.next_poll_at!.getTime()).toBeGreaterThan(NOW.getTime());
    }
    expect(heartbeat.last_ok_at).not.toBeNull();
  });

  it("one failing device does not block the batch", async () => {
    const { db, samples } = fakeDb([device({ id: "ok" }), device({ id: "bad", host: "10.9.9.9" })]);
    const deps: PollDeps = {
      probeSnmp: async (t) => (t.host === "10.9.9.9" ? Promise.reject(new Error("down")) : { uptimeSeconds: 1, ifOperStatus: null, error: null }),
      probeLatency: async (host) => (host === "10.9.9.9" ? { reachable: false, latencyMs: null, packetLossPct: 100, error: "timeout" } : { reachable: true, latencyMs: 1, packetLossPct: 0, error: null }),
    };
    const result = await runPollerTick(db as never, config, "w1", deps, NOW);
    expect(result).toMatchObject({ claimed: 2, inserted: 2, unreachable: 1 });
    expect(samples).toHaveLength(2);
  });

  it("evaluates alert rules only for projects where a device flipped state", async () => {
    const { db } = fakeDb([
      device({ id: "flip", project_id: "p1", last_reachable: true }),
      device({ id: "steady", project_id: "p2", last_reachable: false }),
      device({ id: "first", project_id: "p3", last_reachable: null }),
    ]);
    const deps: PollDeps = {
      probeSnmp: async () => ({ uptimeSeconds: null, ifOperStatus: null, error: "timeout" }),
      probeLatency: async () => ({ reachable: false, latencyMs: null, packetLossPct: 100, error: "timeout" }),
    };
    const evaluate = vi.fn(async () => undefined);
    const result = await runPollerTick(db as never, { ...config, evaluateRulesOnPoll: true }, "w1", deps, NOW, evaluate);
    expect(result.flipped).toBe(1);
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(evaluate).toHaveBeenCalledWith(expect.anything(), "p1");
  });

  it("writes a heartbeat even when nothing is due", async () => {
    const { db, heartbeat } = fakeDb([]);
    const result = await runPollerTick(db as never, config, "w1", okDeps, NOW);
    expect(result.claimed).toBe(0);
    expect(heartbeat.last_ok_at).not.toBeNull();
  });
});

describe("pollerIsStale / resolvePollerConfig", () => {
  it("treats a missing or old heartbeat as stale", () => {
    const cfg = { tickMs: 1000, leaseMs: 20_000 };
    expect(pollerIsStale(null, NOW, cfg)).toBe(true);
    expect(pollerIsStale(new Date(NOW.getTime() - 30_000), NOW, cfg)).toBe(false);
    expect(pollerIsStale(new Date(NOW.getTime() - 61_000), NOW, cfg)).toBe(true);
  });
  it("clamps env overrides", () => {
    const cfg = resolvePollerConfig({ NETPULSE_POLLER_BATCH: "5000", NETPULSE_POLLER_TICK_MS: "abc", NETPULSE_DEVICE_RULES_EVALUATE_ON_POLL: "true" } as NodeJS.ProcessEnv);
    expect(cfg.batch).toBe(1000);
    expect(cfg.tickMs).toBe(1000);
    expect(cfg.evaluateRulesOnPoll).toBe(true);
  });
});
