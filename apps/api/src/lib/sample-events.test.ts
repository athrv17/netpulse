import { describe, expect, it, vi } from "vitest";
import { getSampleEventBus, InMemorySampleEventBus, setSampleEventBus, type SampleEvent } from "./sample-events.js";

const event = (projectId: string, deviceId = "d1"): SampleEvent => ({
  type: "device.sample", projectId, deviceId, ts: "2026-11-28T10:00:00.000Z", reachable: true, latencyMs: 1, packetLossPct: 0, error: null,
});

describe("InMemorySampleEventBus", () => {
  it("delivers only to subscribers of the same project and stops after unsubscribe", () => {
    const bus = new InMemorySampleEventBus();
    const a = vi.fn();
    const b = vi.fn();
    const offA = bus.subscribe("p1", a);
    bus.subscribe("p2", b);
    bus.publish(event("p1"));
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).not.toHaveBeenCalled();
    expect(bus.subscriberCount("p1")).toBe(1);
    offA();
    bus.publish(event("p1"));
    expect(a).toHaveBeenCalledTimes(1);
    expect(bus.subscriberCount("p1")).toBe(0);
  });

  it("supports many listeners without warnings", () => {
    const bus = new InMemorySampleEventBus();
    const warn = vi.spyOn(process, "emitWarning");
    const offs = Array.from({ length: 50 }, () => bus.subscribe("p1", () => undefined));
    expect(bus.subscriberCount("p1")).toBe(50);
    expect(warn).not.toHaveBeenCalled();
    offs.forEach((off) => off());
    warn.mockRestore();
  });

  it("exposes a swappable process-wide bus", () => {
    const original = getSampleEventBus();
    const replacement = new InMemorySampleEventBus();
    setSampleEventBus(replacement);
    expect(getSampleEventBus()).toBe(replacement);
    setSampleEventBus(original);
  });
});
