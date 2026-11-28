/**
 * LLM provider wiring (Phase 5). Any OpenAI-compatible chat endpoint works: OpenAI, Groq, a local
 * Ollama (`http://127.0.0.1:11434/v1`), vLLM, etc. Switching providers is an env change only.
 */
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModel } from "ai";

export type AiConfig = {
  baseUrl: string;
  apiKey: string | null;
  model: string;
  maxSteps: number;
  /** Max tokens the model may generate for one chat turn. */
  maxOutputTokens: number;
};

export const DEFAULT_AI_MAX_STEPS = 6;
export const DEFAULT_AI_MAX_OUTPUT_TOKENS = 1024;

function positiveInt(raw: string | undefined, fallback: number, max: number): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) return fallback;
  return Math.min(n, max);
}

/** Null when `NETPULSE_AI_BASE_URL` or `NETPULSE_AI_MODEL` is missing: AI routes answer 503. */
export function resolveAiConfig(env: NodeJS.ProcessEnv = process.env): AiConfig | null {
  const baseUrl = env.NETPULSE_AI_BASE_URL?.trim().replace(/\/+$/, "");
  const model = env.NETPULSE_AI_MODEL?.trim();
  if (!baseUrl || !model) return null;
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  } catch {
    return null;
  }
  const apiKey = env.NETPULSE_AI_API_KEY?.trim() || null;
  return {
    baseUrl,
    apiKey,
    model,
    maxSteps: positiveInt(env.NETPULSE_AI_MAX_STEPS, DEFAULT_AI_MAX_STEPS, 12),
    maxOutputTokens: positiveInt(env.NETPULSE_AI_MAX_OUTPUT_TOKENS, DEFAULT_AI_MAX_OUTPUT_TOKENS, 8192),
  };
}

export function isAiConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return resolveAiConfig(env) !== null;
}

let modelOverride: LanguageModel | null = null;

/** Tests inject a `MockLanguageModelV2` here so no network is touched. */
export function setAiModelForTests(model: LanguageModel | null): void {
  modelOverride = model;
}

export function getAiModel(config: AiConfig): LanguageModel {
  if (modelOverride) return modelOverride;
  const provider = createOpenAICompatible({
    name: "netpulse-ai",
    baseURL: config.baseUrl,
    // Ollama ignores the key but the OpenAI wire format requires a bearer token to be present.
    apiKey: config.apiKey ?? "netpulse-local",
  });
  return provider.chatModel(config.model);
}

/** Public, secret-free view for the dashboard status pill. */
export function aiStatus(env: NodeJS.ProcessEnv = process.env): { configured: boolean; model: string | null; provider: string | null } {
  const config = resolveAiConfig(env);
  if (!config) return { configured: false, model: null, provider: null };
  let provider: string | null = null;
  try {
    provider = new URL(config.baseUrl).host;
  } catch {
    provider = null;
  }
  return { configured: true, model: config.model, provider };
}
