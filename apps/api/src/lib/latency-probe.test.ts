import { createServer, type Server } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parsePingOutput, pingArgs, probeTcpLatency, resolveLatencyProbeMode } from "./latency-probe.js";

const WINDOWS_PING = `
Pinging 10.0.0.1 with 32 bytes of data:
Reply from 10.0.0.1: bytes=32 time=3ms TTL=64
Reply from 10.0.0.1: bytes=32 time=2ms TTL=64
Request timed out.
Reply from 10.0.0.1: bytes=32 time=4ms TTL=64

Ping statistics for 10.0.0.1:
    Packets: Sent = 4, Received = 3, Lost = 1 (25% loss),
Approximate round trip times in milli-seconds:
    Minimum = 2ms, Maximum = 4ms, Average = 3ms
`;

const LINUX_PING = `
PING 10.0.0.1 (10.0.0.1) 56(84) bytes of data.
64 bytes from 10.0.0.1: icmp_seq=1 ttl=64 time=0.412 ms
64 bytes from 10.0.0.1: icmp_seq=2 ttl=64 time=0.398 ms

--- 10.0.0.1 ping statistics ---
4 packets transmitted, 2 received, 50% packet loss, time 3005ms
rtt min/avg/max/mdev = 0.398/0.405/0.412/0.007 ms
`;

const MAC_PING = `
--- 10.0.0.1 ping statistics ---
4 packets transmitted, 4 packets received, 0.0% packet loss
round-trip min/avg/max/stddev = 1.123/1.456/1.890/0.300 ms
`;

describe("parsePingOutput", () => {
  it("parses Windows output", () => {
    expect(parsePingOutput(WINDOWS_PING)).toEqual({ latencyMs: 3, packetLossPct: 25 });
  });
  it("parses Linux output", () => {
    expect(parsePingOutput(LINUX_PING)).toEqual({ latencyMs: 0.405, packetLossPct: 50 });
  });
  it("parses macOS output", () => {
    expect(parsePingOutput(MAC_PING)).toEqual({ latencyMs: 1.456, packetLossPct: 0 });
  });
  it("returns nulls for garbage", () => {
    expect(parsePingOutput("ping: unknown host")).toEqual({ latencyMs: null, packetLossPct: null });
  });
});

describe("pingArgs", () => {
  it("uses platform specific flags", () => {
    expect(pingArgs("h", 4, 1000, "win32")).toEqual(["-n", "4", "-w", "1000", "h"]);
    expect(pingArgs("h", 4, 1000, "linux")).toEqual(["-c", "4", "-W", "1", "h"]);
    expect(pingArgs("h", 2, 1500, "darwin")).toEqual(["-c", "2", "-W", "1500", "h"]);
  });
});

describe("resolveLatencyProbeMode", () => {
  it("defaults to tcp", () => {
    expect(resolveLatencyProbeMode({} as NodeJS.ProcessEnv)).toBe("tcp");
    expect(resolveLatencyProbeMode({ NETPULSE_LATENCY_PROBE: "ping" } as NodeJS.ProcessEnv)).toBe("ping");
  });
});

describe("probeTcpLatency", () => {
  let server: Server;
  let port: number;
  beforeAll(async () => {
    server = createServer((socket) => socket.end());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as { port: number }).port;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("measures a listening port as reachable with no loss", async () => {
    const result = await probeTcpLatency("127.0.0.1", port, 3, 1000);
    expect(result.reachable).toBe(true);
    expect(result.packetLossPct).toBe(0);
    expect(result.latencyMs).not.toBeNull();
    expect(result.error).toBeNull();
  });

  it("treats a refused port as reachable (host is up) but a blackhole as lost", async () => {
    const closed = await probeTcpLatency("127.0.0.1", port === 1 ? 2 : 1, 2, 500);
    expect(closed.reachable).toBe(true);
    // TEST-NET-1 is unroutable, so connects time out instead of being refused.
    const blackhole = await probeTcpLatency("192.0.2.1", 22, 1, 200);
    expect(blackhole.reachable).toBe(false);
    expect(blackhole.packetLossPct).toBe(100);
    expect(blackhole.error).toContain("timed out");
  }, 10_000);
});
