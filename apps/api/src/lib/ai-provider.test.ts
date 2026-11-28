import { describe, expect, it } from "vitest";
import { aiStatus, isAiConfigured, resolveAiConfig } from "./ai-provider.js";

describe("resolveAiConfig", () => {
  it("is null without a base URL or model", () => {
    expect(resolveAiConfig({})).toBeNull();
    expect(resolveAiConfig({ NETPULSE_AI_BASE_URL: "http://127.0.0.1:11434/v1" })).toBeNull();
    expect(resolveAiConfig({ NETPULSE_AI_MODEL: "x" })).toBeNull();
    expect(isAiConfigured({})).toBe(false);
  });

  it("accepts a local Ollama endpoint without a key and strips trailing slashes", () => {
    const config = resolveAiConfig({ NETPULSE_AI_BASE_URL: "http://127.0.0.1:11434/v1/", NETPULSE_AI_MODEL: "qwen2.5:7b" });
    expect(config).toEqual({ baseUrl: "http://127.0.0.1:11434/v1", apiKey: null, model: "qwen2.5:7b", maxSteps: 6, maxOutputTokens: 1024 });
  });

  it("rejects non-http URLs and clamps step / token counts", () => {
    expect(resolveAiConfig({ NETPULSE_AI_BASE_URL: "ftp://x", NETPULSE_AI_MODEL: "m" })).toBeNull();
    expect(resolveAiConfig({ NETPULSE_AI_BASE_URL: "not a url", NETPULSE_AI_MODEL: "m" })).toBeNull();
    const config = resolveAiConfig({
      NETPULSE_AI_BASE_URL: "https://api.openai.com/v1",
      NETPULSE_AI_MODEL: "gpt-4o-mini",
      NETPULSE_AI_API_KEY: " sk-test ",
      NETPULSE_AI_MAX_STEPS: "40",
      NETPULSE_AI_MAX_OUTPUT_TOKENS: "0",
    });
    expect(config).toMatchObject({ apiKey: "sk-test", maxSteps: 12, maxOutputTokens: 1024 });
  });

  it("aiStatus never includes the key", () => {
    const status = aiStatus({ NETPULSE_AI_BASE_URL: "https://api.groq.com/openai/v1", NETPULSE_AI_MODEL: "llama", NETPULSE_AI_API_KEY: "secret" });
    expect(status).toEqual({ configured: true, model: "llama", provider: "api.groq.com" });
    expect(JSON.stringify(status)).not.toContain("secret");
    expect(aiStatus({})).toEqual({ configured: false, model: null, provider: null });
  });
});
