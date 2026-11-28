import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import websocket from "@fastify/websocket";
import WebSocket from "ws";
import { InMemorySampleEventBus, type SampleEvent } from "../lib/sample-events.js";
import { InMemoryWsTicketStore } from "../lib/ws-tickets.js";
import { ConnectionRegistry, resolveWsMaxConnectionsPerUser, WS_CLOSE_INVALID_TICKET, WS_CLOSE_SESSION_EXPIRED, WS_CLOSE_TOO_MANY, wsRoutes } from "./ws.js";

vi.mock("../lib/db.js", () => ({ prisma: {} }));

const NOW = new Date("2026-11-28T10:00:00.000Z");
const sample = (projectId: string, deviceId: string): SampleEvent => ({
  type: "device.sample", projectId, deviceId, ts: NOW.toISOString(), reachable: false, latencyMs: null, packetLossPct: 100, error: "timeout",
});

function connect(url: string): Promise<{ socket: WebSocket; frames: unknown[]; closed: Promise<{ code: number; reason: string }> }> {
  const socket = new WebSocket(url);
  const frames: unknown[] = [];
  socket.on("message", (data) => frames.push(JSON.parse(data.toString())));
  const closed = new Promise<{ code: number; reason: string }>((resolve) => socket.on("close", (code, reason) => resolve({ code, reason: reason.toString() })));
  return new Promise((resolve, reject) => {
    socket.once("open", () => resolve({ socket, frames, closed }));
    socket.once("error", reject);
    // A server that rejects before "open" fires still emits "close"; surface that as a resolved handle.
    closed.then(() => resolve({ socket, frames, closed }));
  });
}

const waitFor = async (predicate: () => boolean, ms = 2000) => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > ms) throw new Error("timeout waiting for condition");
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe("GET /ws/devices", () => {
  let app: FastifyInstance;
  let base: string;
  let bus: InMemorySampleEventBus;
  let tickets: InMemoryWsTicketStore;
  let clock: Date;

  beforeEach(async () => {
    bus = new InMemorySampleEventBus();
    tickets = new InMemoryWsTicketStore();
    clock = new Date(NOW);
    app = Fastify({ logger: false });
    await app.register(websocket);
    await app.register(async (f) => wsRoutes(f, { bus, tickets, maxPerUser: 2, pingIntervalMs: 50, now: () => clock }), { prefix: "/ws" });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address() as { port: number };
    base = `ws://127.0.0.1:${address.port}/ws/devices`;
  });

  afterEach(async () => {
    await app.close();
  });

  const issue = (userId = "u1", projectId = "p1", sessionMs = 3600_000) =>
    tickets.issue({ userId, projectId, sessionExpiresAt: new Date(clock.getTime() + sessionMs), now: clock, ttlMs: 60_000 });

  it("closes with 4401 for a missing, malformed, unknown or reused ticket", async () => {
    expect((await (await connect(base)).closed).code).toBe(WS_CLOSE_INVALID_TICKET);
    expect((await (await connect(`${base}?ticket=short`)).closed).code).toBe(WS_CLOSE_INVALID_TICKET);
    expect((await (await connect(`${base}?ticket=${"a".repeat(32)}`)).closed).code).toBe(WS_CLOSE_INVALID_TICKET);
    const ticket = issue();
    const first = await connect(`${base}?ticket=${ticket}`);
    await waitFor(() => first.frames.length === 1);
    const reuse = await connect(`${base}?ticket=${ticket}`);
    expect((await reuse.closed).code).toBe(WS_CLOSE_INVALID_TICKET);
    first.socket.close();
  });

  it("streams only the ticket's project and stops after the client disconnects", async () => {
    const a = await connect(`${base}?ticket=${issue("u1", "p1")}`);
    const b = await connect(`${base}?ticket=${issue("u2", "p2")}`);
    await waitFor(() => a.frames.length === 1 && b.frames.length === 1);
    expect(a.frames[0]).toEqual({ type: "ready", projectId: "p1" });
    expect(bus.subscriberCount("p1")).toBe(1);
    bus.publish(sample("p1", "d1"));
    bus.publish(sample("p2", "d2"));
    await waitFor(() => a.frames.length === 2 && b.frames.length === 2);
    expect(a.frames[1]).toMatchObject({ type: "device.sample", deviceId: "d1" });
    expect(b.frames[1]).toMatchObject({ type: "device.sample", deviceId: "d2" });
    a.socket.close();
    await a.closed;
    await waitFor(() => bus.subscriberCount("p1") === 0);
    b.socket.close();
    await b.closed;
  });

  it("caps connections per user with 4429", async () => {
    const one = await connect(`${base}?ticket=${issue("u1")}`);
    const two = await connect(`${base}?ticket=${issue("u1")}`);
    await waitFor(() => one.frames.length === 1 && two.frames.length === 1);
    const three = await connect(`${base}?ticket=${issue("u1")}`);
    expect((await three.closed).code).toBe(WS_CLOSE_TOO_MANY);
    one.socket.close();
    await one.closed;
    const four = await connect(`${base}?ticket=${issue("u1")}`);
    await waitFor(() => four.frames.length === 1);
    two.socket.close();
    four.socket.close();
  });

  it("keeps a socket open when the session expires further out than a timer can count", async () => {
    const thirtyDays = 30 * 24 * 3600_000;
    const handle = await connect(`${base}?ticket=${issue("u1", "p1", thirtyDays)}`);
    await waitFor(() => handle.frames.length === 1);
    await new Promise((r) => setTimeout(r, 150));
    expect(handle.socket.readyState).toBe(WebSocket.OPEN);
    bus.publish(sample("p1", "d1"));
    await waitFor(() => handle.frames.length === 2);
    handle.socket.close();
    await handle.closed;
  });

  it("closes the socket when the issuing session expires", async () => {
    const handle = await connect(`${base}?ticket=${issue("u1", "p1", 100)}`);
    const closed = await handle.closed;
    expect(closed.code).toBe(WS_CLOSE_SESSION_EXPIRED);
  });
});

describe("ConnectionRegistry / env", () => {
  it("counts and releases per user", () => {
    const registry = new ConnectionRegistry(1);
    expect(registry.tryAcquire("u")).toBe(true);
    expect(registry.tryAcquire("u")).toBe(false);
    registry.release("u");
    expect(registry.count("u")).toBe(0);
    expect(registry.tryAcquire("u")).toBe(true);
  });
  it("resolves the per-user cap from env with a safe default", () => {
    expect(resolveWsMaxConnectionsPerUser({} as NodeJS.ProcessEnv)).toBe(5);
    expect(resolveWsMaxConnectionsPerUser({ NETPULSE_WS_MAX_CONNECTIONS_PER_USER: "12" } as NodeJS.ProcessEnv)).toBe(12);
    expect(resolveWsMaxConnectionsPerUser({ NETPULSE_WS_MAX_CONNECTIONS_PER_USER: "0" } as NodeJS.ProcessEnv)).toBe(5);
  });
});
