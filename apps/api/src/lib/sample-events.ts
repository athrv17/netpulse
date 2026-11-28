import { EventEmitter } from "node:events";

/**
 * Live device telemetry fan-out. `insertDeviceSamples` publishes one event per stored sample after
 * commit; `/ws/devices` subscribers receive the events for their project. The in-memory bus serves a
 * single API instance; Phase 4 swaps in a Redis pub/sub implementation behind the same interface.
 */
export type DeviceSampleEvent = {
  type: "device.sample";
  projectId: string;
  deviceId: string;
  ts: string;
  reachable: boolean;
  latencyMs: number | null;
  packetLossPct: number | null;
  error: string | null;
};

export type SampleEvent = DeviceSampleEvent;

export type SampleEventHandler = (event: SampleEvent) => void;

export interface SampleEventBus {
  publish(event: SampleEvent): void;
  /** Returns an unsubscribe function. */
  subscribe(projectId: string, handler: SampleEventHandler): () => void;
  /** Subscribers currently attached for a project (diagnostics / tests). */
  subscriberCount(projectId: string): number;
}

export class InMemorySampleEventBus implements SampleEventBus {
  private readonly emitter = new EventEmitter();

  constructor() {
    // One listener per open socket; the default cap of 10 would warn on a busy dashboard.
    this.emitter.setMaxListeners(0);
  }

  publish(event: SampleEvent): void {
    this.emitter.emit(event.projectId, event);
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
}

let bus: SampleEventBus = new InMemorySampleEventBus();

export function getSampleEventBus(): SampleEventBus {
  return bus;
}

/** Tests and Phase 4 wiring replace the process-wide bus. */
export function setSampleEventBus(next: SampleEventBus): void {
  bus = next;
}
