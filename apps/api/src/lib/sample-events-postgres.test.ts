import { describe, expect, it, vi } from "vitest";
import { PostgresSampleEventBus, resolveSampleBusKind, SAMPLE_EVENTS_CHANNEL, type NotifyClient } from "./sample-events-postgres.js";
import type { SampleEvent } from "./sample-events.js";

const event: SampleEvent = {
  type: "device.sample", projectId: "p1", deviceId: "d1", ts: "2026-11-28T10:00:00.000Z", reachable: true, latencyMs: 1.5, packetLossPct: 0, error: null,
};

function fakeClient() {
  const handlers: Record<string, Array<(arg: never) => void>> = {};
  const client: NotifyClient & { emit: (name: string, arg: unknown) => void; queries: string[]; ended: boolean } = {
    queries: [],
    ended: false,
    connect: vi.fn(async () => undefined),
    query: vi.fn(async (sql: string) => { client.queries.push(sql); }),
    end: vi.fn(async () => { client.ended = true; }),
    on(name: string, handler: (arg: never) => void) {
      (handlers[name] ??= []).push(handler);
      return client;
    },
    emit(name, arg) {
      for (const h of handlers[name] ?? []) h(arg as never);
    },
  };
  return client;
}

describe("PostgresSampleEventBus", () => {
  it("publishes with pg_notify carrying the JSON payload", async () => {
    const executeRaw = vi.fn(async () => 1);
    const bus = new PostgresSampleEventBus({ $executeRaw: executeRaw } as never, "postgres://x");
    bus.publish(event);
    await Promise.resolve();
    expect(executeRaw).toHaveBeenCalledTimes(1);
    const [strings, channel, payload] = executeRaw.mock.calls[0] as unknown as [TemplateStringsArray, string, string];
    expect(strings.join("?")).toContain("pg_notify");
    expect(channel).toBe(SAMPLE_EVENTS_CHANNEL);
    expect(JSON.parse(payload)).toEqual(event);
  });

  it("logs but does not throw when the notify fails", async () => {
    const log = vi.fn();
    const bus = new PostgresSampleEventBus({ $executeRaw: vi.fn(async () => { throw new Error("db down"); }) } as never, undefined, { log });
    bus.publish(event);
    await new Promise((r) => setTimeout(r, 0));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("db down"));
  });

  it("listens on the channel and fans notifications out to project subscribers", async () => {
    const client = fakeClient();
    const bus = new PostgresSampleEventBus({ $executeRaw: vi.fn() } as never, "postgres://x", { listen: true, createClient: () => client });
    const p1 = vi.fn();
    const p2 = vi.fn();
    bus.subscribe("p1", p1);
    bus.subscribe("p2", p2);
    await bus.start();
    expect(client.connect).toHaveBeenCalledTimes(1);
    expect(client.queries).toEqual([`LISTEN ${SAMPLE_EVENTS_CHANNEL}`]);
    client.emit("notification", { channel: SAMPLE_EVENTS_CHANNEL, payload: JSON.stringify(event) });
    client.emit("notification", { channel: "other", payload: JSON.stringify({ ...event, projectId: "p2" }) });
    client.emit("notification", { channel: SAMPLE_EVENTS_CHANNEL, payload: "not json" });
    client.emit("notification", { channel: SAMPLE_EVENTS_CHANNEL, payload: JSON.stringify({ type: "nope" }) });
    expect(p1).toHaveBeenCalledWith(event);
    expect(p2).not.toHaveBeenCalled();
    await bus.stop();
    expect(client.ended).toBe(true);
  });

  it("does not open a connection when listening is off, and reconnects after the connection ends", async () => {
    vi.useFakeTimers();
    try {
      const clients: ReturnType<typeof fakeClient>[] = [];
      const bus = new PostgresSampleEventBus({ $executeRaw: vi.fn() } as never, "postgres://x", {
        listen: true, reconnectDelayMs: 50, createClient: () => { const c = fakeClient(); clients.push(c); return c; },
      });
      await bus.start();
      expect(clients).toHaveLength(1);
      clients[0]!.emit("end", undefined);
      await vi.advanceTimersByTimeAsync(50);
      expect(clients).toHaveLength(2);
      await bus.stop();
      const quiet = new PostgresSampleEventBus({ $executeRaw: vi.fn() } as never, "postgres://x", { createClient: () => { throw new Error("should not connect"); } });
      await quiet.start();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("resolveSampleBusKind", () => {
  it("defaults to postgres outside tests and memory in tests", () => {
    expect(resolveSampleBusKind({} as NodeJS.ProcessEnv)).toBe("postgres");
    expect(resolveSampleBusKind({ NODE_ENV: "test" } as NodeJS.ProcessEnv)).toBe("memory");
    expect(resolveSampleBusKind({ NODE_ENV: "test", NETPULSE_SAMPLE_BUS: "postgres" } as NodeJS.ProcessEnv)).toBe("postgres");
    expect(resolveSampleBusKind({ NETPULSE_SAMPLE_BUS: "memory" } as NodeJS.ProcessEnv)).toBe("memory");
  });
});
