import { randomBytes } from "node:crypto";

/**
 * Short-lived, single-use tickets that let the browser open `/ws/devices` without exposing the
 * HttpOnly session cookie to JavaScript. Issued by `POST /api/ws-ticket` (session auth), redeemed
 * once on the WebSocket upgrade. In-memory for one API instance; Phase 4 moves the store to Redis.
 */
export type WsTicket = {
  userId: string;
  projectId: string;
  /** When the ticket itself stops being redeemable. */
  expiresAt: number;
  /** When the issuing session expires; the socket is closed at this time. */
  sessionExpiresAt: number;
};

export const DEFAULT_WS_TICKET_TTL_MS = 60_000;
const MAX_TICKETS = 10_000;

export function resolveWsTicketTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.NETPULSE_WS_TICKET_TTL_MS;
  if (raw === undefined || raw === "") return DEFAULT_WS_TICKET_TTL_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 5_000 || n > 10 * 60_000) return DEFAULT_WS_TICKET_TTL_MS;
  return Math.trunc(n);
}

export interface WsTicketStore {
  issue(input: { userId: string; projectId: string; sessionExpiresAt: Date; now?: Date; ttlMs?: number }): string;
  /** Returns the ticket once and deletes it; null when unknown, expired or already used. */
  redeem(ticket: string, now?: Date): Promise<WsTicket | null>;
}

export class InMemoryWsTicketStore implements WsTicketStore {
  private readonly tickets = new Map<string, WsTicket>();

  issue(input: { userId: string; projectId: string; sessionExpiresAt: Date; now?: Date; ttlMs?: number }): string {
    const now = input.now ?? new Date();
    this.sweep(now.getTime());
    if (this.tickets.size >= MAX_TICKETS) {
      // Drop the oldest entry rather than grow without bound under a ticket flood.
      const oldest = this.tickets.keys().next().value;
      if (oldest !== undefined) this.tickets.delete(oldest);
    }
    const ticket = randomBytes(24).toString("base64url");
    this.tickets.set(ticket, {
      userId: input.userId,
      projectId: input.projectId,
      expiresAt: Math.min(now.getTime() + (input.ttlMs ?? resolveWsTicketTtlMs()), input.sessionExpiresAt.getTime()),
      sessionExpiresAt: input.sessionExpiresAt.getTime(),
    });
    return ticket;
  }

  async redeem(ticket: string, now = new Date()): Promise<WsTicket | null> {
    const found = this.tickets.get(ticket);
    if (!found) return null;
    this.tickets.delete(ticket);
    if (found.expiresAt <= now.getTime()) return null;
    return found;
  }

  size(): number {
    return this.tickets.size;
  }

  private sweep(nowMs: number): void {
    for (const [key, value] of this.tickets) {
      if (value.expiresAt <= nowMs) this.tickets.delete(key);
    }
  }
}

let store: WsTicketStore = new InMemoryWsTicketStore();

export function getWsTicketStore(): WsTicketStore {
  return store;
}

export function setWsTicketStore(next: WsTicketStore): void {
  store = next;
}

export const WS_TICKET_RE = /^[A-Za-z0-9_-]{32}$/;
