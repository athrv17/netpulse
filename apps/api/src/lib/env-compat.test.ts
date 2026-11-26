import { describe, expect, it, vi } from "vitest";
import { applyEnvCompat } from "./env-compat.js";

describe("applyEnvCompat", () => {
  it("copies legacy TELEMETRY_* values to NETPULSE_* and warns once", () => {
    const env: NodeJS.ProcessEnv = { TELEMETRY_ALLOW_REGISTRATION: "true", TELEMETRY_EMAIL_FROM: "a@b.c" };
    const warn = vi.fn();
    const result = applyEnvCompat(env, warn);
    expect(env.NETPULSE_ALLOW_REGISTRATION).toBe("true");
    expect(env.NETPULSE_EMAIL_FROM).toBe("a@b.c");
    expect(result.copied.sort()).toEqual(["TELEMETRY_ALLOW_REGISTRATION", "TELEMETRY_EMAIL_FROM"]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("never overrides an explicitly set NETPULSE_* value", () => {
    const env: NodeJS.ProcessEnv = { TELEMETRY_API_KEY: "old", NETPULSE_API_KEY: "new" };
    const warn = vi.fn();
    const result = applyEnvCompat(env, warn);
    expect(env.NETPULSE_API_KEY).toBe("new");
    expect(result.skipped).toEqual(["TELEMETRY_API_KEY"]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("handles the NEXT_PUBLIC_ prefix", () => {
    const env: NodeJS.ProcessEnv = { NEXT_PUBLIC_TELEMETRY_APP: "dash" };
    applyEnvCompat(env, () => {});
    expect(env.NEXT_PUBLIC_NETPULSE_APP).toBe("dash");
    expect(env.NETPULSE_APP).toBeUndefined();
  });

  it("is a no-op when nothing legacy is set", () => {
    const env: NodeJS.ProcessEnv = { NETPULSE_APP: "x", PORT: "3001" };
    const warn = vi.fn();
    expect(applyEnvCompat(env, warn)).toEqual({ copied: [], skipped: [] });
    expect(warn).not.toHaveBeenCalled();
  });
});
