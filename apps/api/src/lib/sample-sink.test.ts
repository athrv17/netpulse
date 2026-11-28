import { afterEach, describe, expect, it, vi } from "vitest";
import {
  decodeStreamSample,
  encodeStreamSample,
  PostgresSampleSink,
  RedisStreamSampleSink,
  resolveSampleSink,
  resolveSampleSinkKind,
  resolveSampleStreamMaxLen,
  setSampleSink,
  storeDeviceSamples,
} from "./sample-sink.js";

const NOW = new Date("2026-11-28T10:00:00.000Z");

afterEach(() => setSampleSink(null));

describe("sink selection", () => {
  it("defaults to postgres and requires REDIS_URL for redis", () => {
    expect(resolveSampleSinkKind({} as NodeJS.ProcessEnv)).toBe("postgres");
    expect(resolveSampleSinkKind({ NETPULSE_SAMPLE_SINK: "redis" } as NodeJS.ProcessEnv)).toBe("redis");
    expect(resolveSampleSink({} as NodeJS.ProcessEnv).kind).toBe("postgres");
    expect(() => resolveSampleSink({ NETPULSE_SAMPLE_SINK: "redis" } as NodeJS.ProcessEnv)).toThrow(/REDIS_URL/);
    expect(resolveSampleStreamMaxLen({ NETPULSE_SAMPLE_STREAM_MAXLEN: "5" } as NodeJS.ProcessEnv)).toBe(1_000_000);
    expect(resolveSampleStreamMaxLen({ NETPULSE_SAMPLE_STREAM_MAXLEN: "20000" } as NodeJS.ProcessEnv)).toBe(20_000);
  });
});

describe("stream payload codec", () => {
  it("materialises ts and round-trips a sample", () => {
    const encoded = encodeStreamSample({ deviceId: "d1", reachable: true, latencyMs: 2.5, ifOperStatus: { "1": "up" } }, NOW);
    const decoded = decodeStreamSample(encoded);
    expect(decoded).toEqual({ deviceId: "d1", reachable: true, latencyMs: 2.5, ifOperStatus: { "1": "up" }, ts: NOW });
    const explicit = decodeStreamSample(encodeStreamSample({ deviceId: "d1", reachable: false, ts: new Date(NOW.getTime() - 5000) }, NOW));
    expect(explicit!.ts).toEqual(new Date(NOW.getTime() - 5000));
  });
  it("rejects malformed payloads", () => {
    expect(decodeStreamSample("nope")).toBeNull();
    expect(decodeStreamSample(JSON.stringify({ deviceId: "d1" }))).toBeNull();
    expect(decodeStreamSample(JSON.stringify({ deviceId: "d1", reachable: true, ts: "garbage" }))).toBeNull();
  });
});

describe("RedisStreamSampleSink", () => {
  it("XADDs one capped entry per sample and returns the count without touching Postgres", async () => {
    const xadd = vi.fn(async () => "1-0");
    const sink = new RedisStreamSampleSink({ xadd } as never, "netpulse:samples", 1000);
    const stored = await sink.store(undefined, [{ deviceId: "a", reachable: true }, { deviceId: "b", reachable: false }], NOW);
    expect(stored).toBe(2);
    expect(xadd).toHaveBeenCalledTimes(2);
    expect(xadd.mock.calls[0]!.slice(0, 5)).toEqual(["netpulse:samples", "MAXLEN", "~", 1000, "*"]);
    const secondCall = xadd.mock.calls[1] as unknown as unknown[];
    expect(JSON.parse(secondCall[6] as string)).toMatchObject({ deviceId: "b", ts: NOW.toISOString() });
    expect(await sink.store(undefined, [], NOW)).toBe(0);
  });
});

describe("storeDeviceSamples", () => {
  it("routes through the configured sink", async () => {
    const store = vi.fn(async () => 7);
    setSampleSink({ kind: "redis", store });
    expect(await storeDeviceSamples({} as never, [{ deviceId: "a", reachable: true }], NOW)).toBe(7);
    expect(store).toHaveBeenCalledWith({}, [{ deviceId: "a", reachable: true }], NOW);
    expect(new PostgresSampleSink().kind).toBe("postgres");
  });
});
