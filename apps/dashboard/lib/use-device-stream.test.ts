import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { nextBackoff, useDeviceStream, type DeviceSampleEvent } from "./use-device-stream";

class FakeSocket {
  static instances: FakeSocket[] = [];
  url: string;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  closed = false;
  constructor(url: string) {
    this.url = url;
    FakeSocket.instances.push(this);
  }
  close() {
    this.closed = true;
  }
  emit(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  drop() {
    this.onclose?.({});
  }
}

const sample: DeviceSampleEvent = { type: "device.sample", projectId: "p1", deviceId: "d1", ts: "2026-11-28T10:00:00.000Z", reachable: false, latencyMs: null, packetLossPct: 100, error: "timeout" };

afterEach(() => {
  cleanup();
  FakeSocket.instances = [];
  vi.useRealTimers();
});

describe("useDeviceStream", () => {
  it("fetches a ticket, connects with it, reports live on ready and forwards samples", async () => {
    const fetchTicket = vi.fn(async () => ({ ticket: "t1", url: "ws://api.test/ws/devices" }));
    const onSample = vi.fn();
    const { result } = renderHook(() => useDeviceStream({ onSample, fetchTicket, WebSocketImpl: FakeSocket as unknown as typeof WebSocket }));
    expect(result.current).toBe("connecting");
    await act(async () => { await Promise.resolve(); });
    expect(fetchTicket).toHaveBeenCalledTimes(1);
    expect(FakeSocket.instances[0]!.url).toBe("ws://api.test/ws/devices?ticket=t1");
    act(() => FakeSocket.instances[0]!.emit({ type: "ready", projectId: "p1" }));
    expect(result.current).toBe("live");
    act(() => FakeSocket.instances[0]!.emit(sample));
    expect(onSample).toHaveBeenCalledWith(sample);
    act(() => FakeSocket.instances[0]!.emit({ type: "unknown" }));
    expect(onSample).toHaveBeenCalledTimes(1);
  });

  it("reconnects with a fresh ticket after the socket drops, backing off between attempts", async () => {
    vi.useFakeTimers();
    let n = 0;
    const fetchTicket = vi.fn(async () => ({ ticket: `t${++n}`, url: "ws://api.test/ws/devices" }));
    const { result } = renderHook(() => useDeviceStream({ onSample: vi.fn(), fetchTicket, WebSocketImpl: FakeSocket as unknown as typeof WebSocket, minBackoffMs: 100, maxBackoffMs: 400 }));
    await act(async () => { await Promise.resolve(); });
    act(() => FakeSocket.instances[0]!.drop());
    expect(result.current).toBe("offline");
    await act(async () => { vi.advanceTimersByTime(99); await Promise.resolve(); });
    expect(fetchTicket).toHaveBeenCalledTimes(1);
    await act(async () => { vi.advanceTimersByTime(1); await Promise.resolve(); });
    expect(fetchTicket).toHaveBeenCalledTimes(2);
    expect(FakeSocket.instances[1]!.url).toContain("ticket=t2");
    act(() => FakeSocket.instances[1]!.drop());
    await act(async () => { vi.advanceTimersByTime(199); await Promise.resolve(); });
    expect(fetchTicket).toHaveBeenCalledTimes(2);
    await act(async () => { vi.advanceTimersByTime(1); await Promise.resolve(); });
    expect(fetchTicket).toHaveBeenCalledTimes(3);
  });

  it("retries when the ticket request fails and stays offline meanwhile", async () => {
    vi.useFakeTimers();
    const fetchTicket = vi.fn(async () => { throw new Error("401"); });
    const { result } = renderHook(() => useDeviceStream({ onSample: vi.fn(), fetchTicket, WebSocketImpl: FakeSocket as unknown as typeof WebSocket, minBackoffMs: 100 }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(result.current).toBe("offline");
    expect(FakeSocket.instances).toHaveLength(0);
    await act(async () => { vi.advanceTimersByTime(100); await Promise.resolve(); });
    expect(fetchTicket).toHaveBeenCalledTimes(2);
  });

  it("closes the socket on unmount without reconnecting, and reports disabled when off", async () => {
    const fetchTicket = vi.fn(async () => ({ ticket: "t1", url: "ws://api.test/ws/devices" }));
    const { unmount } = renderHook(() => useDeviceStream({ onSample: vi.fn(), fetchTicket, WebSocketImpl: FakeSocket as unknown as typeof WebSocket }));
    await act(async () => { await Promise.resolve(); });
    unmount();
    expect(FakeSocket.instances[0]!.closed).toBe(true);
    expect(FakeSocket.instances[0]!.onclose).toBeNull();
    const { result } = renderHook(() => useDeviceStream({ enabled: false, onSample: vi.fn(), fetchTicket }));
    expect(result.current).toBe("disabled");
    expect(fetchTicket).toHaveBeenCalledTimes(1);
  });
});

describe("nextBackoff", () => {
  it("doubles within bounds", () => {
    expect(nextBackoff(100, 100, 400)).toBe(200);
    expect(nextBackoff(300, 100, 400)).toBe(400);
    expect(nextBackoff(0, 100, 400)).toBe(100);
  });
});
