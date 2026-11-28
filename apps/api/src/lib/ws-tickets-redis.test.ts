import { describe, expect, it, vi } from "vitest";
import { RedisWsTicketStore, WS_TICKET_KEY_PREFIX } from "./ws-tickets-redis.js";
import { WS_TICKET_RE } from "./ws-tickets.js";

const NOW = new Date("2026-11-28T10:00:00.000Z");

/** Fake Redis with SET PX and the GET+DEL Lua script, including TTL expiry. */
function fakeRedis() {
  const store = new Map<string, { value: string; expiresAt: number }>();
  let clock = NOW.getTime();
  return {
    tick(ms: number) { clock += ms; },
    set: vi.fn(async (key: string, value: string, _px: string, ttl: number) => { store.set(key, { value, expiresAt: clock + ttl }); return "OK"; }),
    eval: vi.fn(async (_script: string, _n: number, key: string) => {
      const found = store.get(key);
      if (!found || found.expiresAt <= clock) { store.delete(key); return null; }
      store.delete(key);
      return found.value;
    }),
    size: () => store.size,
  };
}

describe("RedisWsTicketStore", () => {
  it("stores the ticket under a prefixed key with a PX ttl and redeems it exactly once", async () => {
    const redis = fakeRedis();
    const tickets = new RedisWsTicketStore(redis as never);
    const ticket = tickets.issue({ userId: "u1", projectId: "p1", sessionExpiresAt: new Date(NOW.getTime() + 3600_000), now: NOW, ttlMs: 60_000 });
    expect(WS_TICKET_RE.test(ticket)).toBe(true);
    await Promise.resolve();
    expect(redis.set).toHaveBeenCalledWith(WS_TICKET_KEY_PREFIX + ticket, expect.any(String), "PX", 60_000);
    expect(await tickets.redeem(ticket, new Date(NOW.getTime() + 1000))).toMatchObject({ userId: "u1", projectId: "p1" });
    expect(await tickets.redeem(ticket, new Date(NOW.getTime() + 1000))).toBeNull();
    expect(redis.size()).toBe(0);
  });

  it("caps the ttl at the session expiry and rejects expired or foreign values", async () => {
    const redis = fakeRedis();
    const tickets = new RedisWsTicketStore(redis as never);
    tickets.issue({ userId: "u1", projectId: "p1", sessionExpiresAt: new Date(NOW.getTime() + 5000), now: NOW, ttlMs: 60_000 });
    await Promise.resolve();
    expect(redis.set.mock.calls[0]![3]).toBe(5000);
    const ticket = tickets.issue({ userId: "u1", projectId: "p1", sessionExpiresAt: new Date(NOW.getTime() + 3600_000), now: NOW, ttlMs: 1000 });
    await Promise.resolve();
    redis.tick(1500);
    expect(await tickets.redeem(ticket, new Date(NOW.getTime() + 1500))).toBeNull();
    expect(await tickets.redeem("unknown", NOW)).toBeNull();
  });
});
