"use client";
import { useEffect, useRef, useState } from "react";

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

export type DeviceStreamStatus = "connecting" | "live" | "offline" | "disabled";

export type DeviceStreamOptions = {
  enabled?: boolean;
  onSample: (event: DeviceSampleEvent) => void;
  /** Test seam: replaces `fetch("/api/ws-ticket")`. */
  fetchTicket?: () => Promise<{ ticket: string; url: string }>;
  /** Test seam: WebSocket constructor. */
  WebSocketImpl?: typeof WebSocket;
  /** Reconnect backoff bounds. */
  minBackoffMs?: number;
  maxBackoffMs?: number;
};

export async function requestDeviceStreamTicket(): Promise<{ ticket: string; url: string }> {
  const response = await fetch("/api/ws-ticket", { method: "POST", cache: "no-store" });
  if (!response.ok) throw new Error(`ticket request failed (${response.status})`);
  return response.json();
}

export function nextBackoff(current: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, current * 2));
}

/**
 * Keeps one WebSocket to `/ws/devices` open for the current project, reconnecting with backoff and
 * a fresh single-use ticket each time. Returns the connection status so the caller can fall back to
 * polling while offline.
 */
export function useDeviceStream({
  enabled = true,
  onSample,
  fetchTicket = requestDeviceStreamTicket,
  WebSocketImpl,
  minBackoffMs = 1000,
  maxBackoffMs = 30_000,
}: DeviceStreamOptions): DeviceStreamStatus {
  const [status, setStatus] = useState<DeviceStreamStatus>(enabled ? "connecting" : "disabled");
  const onSampleRef = useRef(onSample);
  onSampleRef.current = onSample;

  useEffect(() => {
    if (!enabled) {
      setStatus("disabled");
      return;
    }
    const Impl = WebSocketImpl ?? (typeof WebSocket !== "undefined" ? WebSocket : undefined);
    if (!Impl) {
      setStatus("offline");
      return;
    }
    let socket: WebSocket | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let backoff = minBackoffMs;
    let stopped = false;

    const schedule = () => {
      if (stopped) return;
      setStatus("offline");
      timer = setTimeout(connect, backoff);
      backoff = nextBackoff(backoff, minBackoffMs, maxBackoffMs);
    };

    async function connect() {
      if (stopped) return;
      setStatus("connecting");
      let ticket: { ticket: string; url: string };
      try {
        ticket = await fetchTicket();
      } catch {
        schedule();
        return;
      }
      if (stopped) return;
      const ws = new Impl!(`${ticket.url}?ticket=${encodeURIComponent(ticket.ticket)}`);
      socket = ws;
      ws.onmessage = (message) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(String(message.data));
        } catch {
          return;
        }
        const frame = parsed as { type?: string };
        if (frame.type === "ready") {
          backoff = minBackoffMs;
          setStatus("live");
        } else if (frame.type === "device.sample") {
          onSampleRef.current(parsed as DeviceSampleEvent);
        }
      };
      ws.onclose = () => {
        if (socket === ws) socket = null;
        schedule();
      };
      ws.onerror = () => {
        // onclose follows and handles the retry.
      };
    }

    void connect();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (socket) {
        socket.onclose = null;
        socket.close();
      }
    };
  }, [enabled, fetchTicket, WebSocketImpl, minBackoffMs, maxBackoffMs]);

  return status;
}
