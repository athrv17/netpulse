import { describe, expect, it } from "vitest";
import { HOSTED_API_URL } from "./hosted-cloud";
import { buildNextEnvLocal, nodeInstall, nodeSetup, reactInstall, reactSetup } from "./sdk-setup-snippets";

describe("sdk setup snippets", () => {
  it("uses the default API URL and the NetPulse package names", () => {
    expect(reactInstall).toContain("@netpulse/core");
    expect(nodeInstall).toContain("@netpulse/node");
    expect(reactSetup).toContain(HOSTED_API_URL);
    expect(nodeSetup).toContain(HOSTED_API_URL);
    expect(nodeSetup).toContain("NETPULSE_API_KEY");
  });

  it("does not reference removed SDKs", () => {
    for (const s of [reactInstall, reactSetup, nodeInstall, nodeSetup]) {
      expect(s).not.toContain("@netpulse/next");
      expect(s).not.toContain("react-native");
      expect(s).not.toContain("telemetry-tracker");
    }
  });

  it("builds an env file that embeds the key and app", () => {
    const env = buildNextEnvLocal("tt_live_pub_secret", "edge-agent");
    expect(env).toContain("NETPULSE_API_KEY=tt_live_pub_secret");
    expect(env).toContain("NETPULSE_APP=edge-agent");
    expect(env).toContain(`NETPULSE_INGEST_URL=${HOSTED_API_URL}`);
  });
});
