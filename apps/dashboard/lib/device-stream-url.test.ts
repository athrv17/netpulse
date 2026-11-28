import { describe, expect, it } from "vitest";
import { resolveDeviceStreamUrl } from "./device-stream-url";

describe("resolveDeviceStreamUrl", () => {
  it("derives ws(s) from the API base when no public override is set", () => {
    expect(resolveDeviceStreamUrl("/ws/devices", {} as NodeJS.ProcessEnv, "http://localhost:3001")).toBe("ws://localhost:3001/ws/devices");
    expect(resolveDeviceStreamUrl("ws/devices", {} as NodeJS.ProcessEnv, "https://api.example.com/")).toBe("wss://api.example.com/ws/devices");
  });
  it("prefers NEXT_PUBLIC_NETPULSE_WS_URL", () => {
    expect(resolveDeviceStreamUrl("/ws/devices", { NEXT_PUBLIC_NETPULSE_WS_URL: "wss://ws.example.com/" } as unknown as NodeJS.ProcessEnv, "http://internal:3001")).toBe("wss://ws.example.com/ws/devices");
  });
});
