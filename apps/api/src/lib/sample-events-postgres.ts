import { EventEmitter } from "node:events";
import type { PrismaClient } from "@prisma/client";
import pg from "pg";
import type { SampleEvent, SampleEventBus, SampleEventHandler } from "./sample-events.js";

export const SAMPLE_EVENTS_CHANNEL = "netpulse_samples";

/** Minimal surface of a `pg.Client` the bus needs; injected in tests. */
export type NotifyClient = {
  connect(): Promise<void>;
  query(sql: string): Promise<unknown>;
  end(): Promise<void>;
  on(event: "notification", handler: (msg: { channel: string; payload?: string }) => void): unknown;
  on(event: "error", handler: (err: Error) => void): unknown;
  on(event: "end", handler: () => void): unknown;
};

export type PostgresSampleEventBusOptions = {
  /** Opens a dedicated LISTEN connection so this process receives events from every publisher. API instances set this; the poller does not. */
  listen?: boolean;
  createClient?: () => NotifyClient;
  reconnectDelayMs?: number;
  log?: (line: string) => void;
};

/**
 * Cross-process `SampleEventBus` over Postgres LISTEN/NOTIFY. The poller, the agent-ingest route
 * and any API instance publish with `pg_notify`; each API instance holds one listening connection
 * and fans the payload out to its local WebSocket subscribers. No Redis needed until Phase 4.
 */
export class PostgresSampleEventBus implements SampleEventBus {
  private readonly emitter = new EventEmitter();
  private client: NotifyClient | null = null;
  private stopped = false;
  private readonly listen: boolean;
  private readonly createClient: () => NotifyClient;
  private readonly reconnectDelayMs: number;
  private readonly log: (line: string) => void;

  constructor(
    private readonly prisma: Pick<PrismaClient, "$executeRaw">,
    databaseUrl: string | undefined,
    options: PostgresSampleEventBusOptions = {}
  ) {
    this.emitter.setMaxListeners(0);
    this.listen = options.listen ?? false;
    this.reconnectDelayMs = options.reconnectDelayMs ?? 2000;
    this.log = options.log ?? ((line) => console.error(line));
    this.createClient =
      options.createClient ??
      (() => new pg.Client({ connectionString: databaseUrl }) as unknown as NotifyClient);
  }

  publish(event: SampleEvent): void {
    const payload = JSON.stringify(event);
    // Fire-and-forget: a lost notification only delays the dashboard until its next poll.
    void this.prisma
      .$executeRaw`SELECT pg_notify(${SAMPLE_EVENTS_CHANNEL}, ${payload})`
      .catch((error: unknown) => this.log(JSON.stringify({ ok: false, bus: "postgres", op: "publish", error: String(error) })));
  }

  subscribe(projectId: string, handler: SampleEventHandler): () => void {
    this.emitter.on(projectId, handler);
    return () => {
      this.emitter.off(projectId, handler);
    };
  }

  subscriberCount(projectId: string): number {
    return this.emitter.listenerCount(projectId);
  }

  /** Deliver a raw notification payload to local subscribers; exported for tests. */
  handlePayload(payload: string | undefined): void {
    if (!payload) return;
    let event: SampleEvent;
    try {
      event = JSON.parse(payload) as SampleEvent;
    } catch {
      return;
    }
    if (!event || event.type !== "device.sample" || typeof event.projectId !== "string") return;
    this.emitter.emit(event.projectId, event);
  }

  async start(): Promise<void> {
    if (!this.listen || this.client) return;
    const client = this.createClient();
    this.client = client;
    client.on("notification", (msg) => {
      if (msg.channel === SAMPLE_EVENTS_CHANNEL) this.handlePayload(msg.payload);
    });
    client.on("error", (err) => this.log(JSON.stringify({ ok: false, bus: "postgres", op: "listen", error: err.message })));
    client.on("end", () => {
      this.client = null;
      if (!this.stopped) setTimeout(() => void this.start().catch(() => undefined), this.reconnectDelayMs);
    });
    await client.connect();
    await client.query(`LISTEN ${SAMPLE_EVENTS_CHANNEL}`);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    const client = this.client;
    this.client = null;
    if (client) await client.end().catch(() => undefined);
  }
}

export function resolveSampleBusKind(env: NodeJS.ProcessEnv = process.env): "memory" | "postgres" {
  if (env.NETPULSE_SAMPLE_BUS === "memory") return "memory";
  if (env.NETPULSE_SAMPLE_BUS === "postgres") return "postgres";
  return env.NODE_ENV === "test" ? "memory" : "postgres";
}
