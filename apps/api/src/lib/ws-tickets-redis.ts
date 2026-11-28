import { randomBytes } from "node:crypto";
import type { RedisLike } from "./redis.js";
import { resolveWsTicketTtlMs, type WsTicket, type WsTicketStore } from "./ws-tickets.js";

/**
 * Ticket store shared by every API instance behind the load balancer: a ticket issued by one
 * instance must redeem on another. Keys expire on their own; redeem is an atomic GET+DEL.
 */
export const WS_TICKET_KEY_PREFIX = "netpulse:wsticket:";

// GETDEL needs Redis 6.2; this Lua script gives the same atomicity on Redis 5.
const GET_AND_DELETE = `local v = redis.call('GET', KEYS[1]); if v then redis.call('DEL', KEYS[1]) end; return v`;

export class RedisWsTicketStore implements WsTicketStore {
  constructor(private readonly redis: Pick<RedisLike, "set" | "eval">, private readonly prefix = WS_TICKET_KEY_PREFIX) {}

  /** Writes asynchronously; the ticket string is returned at once and the socket handshake follows later. */
  issue(input: { userId: string; projectId: string; sessionExpiresAt: Date; now?: Date; ttlMs?: number }): string {
    const now = input.now ?? new Date();
    const expiresAt = Math.min(now.getTime() + (input.ttlMs ?? resolveWsTicketTtlMs()), input.sessionExpiresAt.getTime());
    const ticket = randomBytes(24).toString("base64url");
    const value: WsTicket = { userId: input.userId, projectId: input.projectId, expiresAt, sessionExpiresAt: input.sessionExpiresAt.getTime() };
    const px = Math.max(1, expiresAt - now.getTime());
    void this.redis.set(this.prefix + ticket, JSON.stringify(value), "PX", px).catch(() => undefined);
    return ticket;
  }

  async redeem(ticket: string, now = new Date()): Promise<WsTicket | null> {
    const raw = (await this.redis.eval(GET_AND_DELETE, 1, this.prefix + ticket)) as string | null;
    if (!raw) return null;
    let parsed: WsTicket;
    try {
      parsed = JSON.parse(raw) as WsTicket;
    } catch {
      return null;
    }
    if (parsed.expiresAt <= now.getTime()) return null;
    return parsed;
  }
}
