import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import type { WebSocket } from "ws";
import { prisma } from "../lib/db.js";
import { getSessionTokenFromRequest, requireSessionUser } from "../lib/auth-session.js";
import { resolveReadProjectIdWithSession } from "../lib/read-project-request.js";
import { getSampleEventBus, type SampleEventBus } from "../lib/sample-events.js";
import { getWsTicketStore, resolveWsTicketTtlMs, WS_TICKET_RE, type WsTicketStore } from "../lib/ws-tickets.js";

export const WS_CLOSE_INVALID_TICKET = 4401;
export const WS_CLOSE_TOO_MANY = 4429;
export const WS_CLOSE_SESSION_EXPIRED = 4440;
export const WS_PING_INTERVAL_MS = 25_000;
/** Largest delay Node's setTimeout accepts without overflowing to 1 ms. */
export const MAX_TIMER_MS = 2_147_483_647;

export function resolveWsMaxConnectionsPerUser(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.NETPULSE_WS_MAX_CONNECTIONS_PER_USER;
  if (raw === undefined || raw === "") return 5;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1 || n > 1000) return 5;
  return Math.trunc(n);
}

export function wsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NETPULSE_WS_ENABLED !== "false";
}

export type WsRouteDeps = {
  bus?: SampleEventBus;
  tickets?: WsTicketStore;
  maxPerUser?: number;
  pingIntervalMs?: number;
  now?: () => Date;
};

/** Tracks open sockets per user so one browser cannot exhaust the fan-out. */
export class ConnectionRegistry {
  private readonly perUser = new Map<string, number>();
  constructor(private readonly max: number) {}
  tryAcquire(userId: string): boolean {
    const current = this.perUser.get(userId) ?? 0;
    if (current >= this.max) return false;
    this.perUser.set(userId, current + 1);
    return true;
  }
  release(userId: string): void {
    const current = this.perUser.get(userId) ?? 0;
    if (current <= 1) this.perUser.delete(userId);
    else this.perUser.set(userId, current - 1);
  }
  count(userId: string): number {
    return this.perUser.get(userId) ?? 0;
  }
}

/**
 * `GET /ws/devices?ticket=<ticket>`: upgrade, redeem the single-use ticket, then stream
 * `device.sample` frames for the ticket's project until the client leaves or the session expires.
 * Registered on an instance that already has `@fastify/websocket`.
 */
export async function wsRoutes(app: FastifyInstance, deps: WsRouteDeps = {}) {
  const bus = deps.bus ?? getSampleEventBus();
  const tickets = deps.tickets ?? getWsTicketStore();
  const registry = new ConnectionRegistry(deps.maxPerUser ?? resolveWsMaxConnectionsPerUser());
  const pingIntervalMs = deps.pingIntervalMs ?? WS_PING_INTERVAL_MS;
  const now = deps.now ?? (() => new Date());

  app.get<{ Querystring: { ticket?: string } }>("/devices", { websocket: true }, async (socket: WebSocket, request) => {
    const raw = request.query.ticket;
    const ticket = raw && WS_TICKET_RE.test(raw) ? await tickets.redeem(raw, now()) : null;
    if (!ticket) {
      socket.close(WS_CLOSE_INVALID_TICKET, "invalid or expired ticket");
      return;
    }
    if (!registry.tryAcquire(ticket.userId)) {
      socket.close(WS_CLOSE_TOO_MANY, "too many connections");
      return;
    }
    const send = (payload: unknown) => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(payload));
    };
    const unsubscribe = bus.subscribe(ticket.projectId, (event) => send(event));
    const ping = setInterval(() => {
      if (socket.readyState === socket.OPEN) socket.ping();
    }, pingIntervalMs);
    // setTimeout overflows (and fires at once) past 2^31-1 ms, which a 30-day session exceeds; re-arm in slices.
    let sessionTimer: ReturnType<typeof setTimeout> | null = null;
    const armSessionTimer = () => {
      const remaining = Math.max(0, ticket.sessionExpiresAt - now().getTime());
      sessionTimer =
        remaining > MAX_TIMER_MS
          ? setTimeout(armSessionTimer, MAX_TIMER_MS)
          : setTimeout(() => socket.close(WS_CLOSE_SESSION_EXPIRED, "session expired"), remaining);
    };
    armSessionTimer();
    let released = false;
    const cleanup = () => {
      if (released) return;
      released = true;
      clearInterval(ping);
      if (sessionTimer) clearTimeout(sessionTimer);
      unsubscribe();
      registry.release(ticket.userId);
    };
    socket.on("close", cleanup);
    socket.on("error", cleanup);
    // Clients only listen; anything they send is ignored (no command surface on this socket).
    socket.on("message", () => undefined);
    send({ type: "ready", projectId: ticket.projectId });
  });
}

/**
 * `POST /api/ws-ticket`: session + project scoped. Returns a short-lived ticket the browser presents
 * on the WebSocket upgrade, so the HttpOnly session cookie never reaches client-side JavaScript.
 */
export async function wsTicketRoutes(app: FastifyInstance, deps: { tickets?: WsTicketStore } = {}) {
  const tickets = deps.tickets ?? getWsTicketStore();
  app.post("/ws-ticket", async (request: FastifyRequest, reply: FastifyReply) => {
    if (!wsEnabled()) return reply.code(404).send({ error: "Live updates are disabled" });
    const session = await requireSessionUser(request, reply);
    if (!session) return;
    const projectId = await resolveReadProjectIdWithSession(request, reply, session);
    if (!projectId) return;
    const token = getSessionTokenFromRequest(request);
    const row = token ? await prisma.userSession.findFirst({ where: { id: token }, select: { expires_at: true } }) : null;
    if (!row) return reply.code(401).send({ error: "Authentication required" });
    const ttlMs = resolveWsTicketTtlMs();
    const ticket = tickets.issue({ userId: session.userId, projectId, sessionExpiresAt: row.expires_at, ttlMs });
    reply.header("Cache-Control", "no-store");
    return { ticket, expiresInMs: ttlMs, path: "/ws/devices" };
  });
}
