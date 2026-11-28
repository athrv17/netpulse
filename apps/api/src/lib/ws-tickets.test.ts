import { describe, expect, it } from "vitest";
import { InMemoryWsTicketStore, resolveWsTicketTtlMs, WS_TICKET_RE } from "./ws-tickets.js";

const NOW = new Date("2026-11-28T10:00:00.000Z");
const later = (ms: number) => new Date(NOW.getTime() + ms);

describe("InMemoryWsTicketStore", () => {
  it("issues url-safe tickets that redeem exactly once", () => {
    const store = new InMemoryWsTicketStore();
    const ticket = store.issue({ userId: "u1", projectId: "p1", sessionExpiresAt: later(3600_000), now: NOW });
    expect(WS_TICKET_RE.test(ticket)).toBe(true);
    expect(store.redeem(ticket, later(1000))).toMatchObject({ userId: "u1", projectId: "p1", sessionExpiresAt: later(3600_000).getTime() });
    expect(store.redeem(ticket, later(1000))).toBeNull();
    expect(store.redeem("nope", NOW)).toBeNull();
  });

  it("expires after the ttl and never outlives the session", () => {
    const store = new InMemoryWsTicketStore();
    const ticket = store.issue({ userId: "u1", projectId: "p1", sessionExpiresAt: later(3600_000), now: NOW, ttlMs: 60_000 });
    expect(store.redeem(ticket, later(60_000))).toBeNull();
    const short = store.issue({ userId: "u1", projectId: "p1", sessionExpiresAt: later(5_000), now: NOW, ttlMs: 60_000 });
    expect(store.redeem(short, later(6_000))).toBeNull();
  });

  it("sweeps expired tickets on issue", () => {
    const store = new InMemoryWsTicketStore();
    store.issue({ userId: "u1", projectId: "p1", sessionExpiresAt: later(3600_000), now: NOW, ttlMs: 1000 });
    expect(store.size()).toBe(1);
    store.issue({ userId: "u1", projectId: "p1", sessionExpiresAt: later(3600_000), now: later(2000), ttlMs: 1000 });
    expect(store.size()).toBe(1);
  });
});

describe("resolveWsTicketTtlMs", () => {
  it("defaults and clamps", () => {
    expect(resolveWsTicketTtlMs({} as NodeJS.ProcessEnv)).toBe(60_000);
    expect(resolveWsTicketTtlMs({ NETPULSE_WS_TICKET_TTL_MS: "30000" } as NodeJS.ProcessEnv)).toBe(30_000);
    expect(resolveWsTicketTtlMs({ NETPULSE_WS_TICKET_TTL_MS: "1" } as NodeJS.ProcessEnv)).toBe(60_000);
  });
});
