"use client";
import { useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport, type UIMessage } from "ai";
import type { AiStatus } from "@/lib/anomalies";
import { DeviceSparkline } from "../devices/DeviceSparkline";

const buttonClass = "rounded border border-border px-3 py-2 hover:bg-muted disabled:opacity-50";

export const SUGGESTED_PROMPTS = [
  "Which devices are down right now?",
  "Any anomalies in the last 24 hours?",
  "Summarise the alerts from the last 6 hours.",
  "What is the uptime of each device over the last day?",
];

type ToolPart = {
  type: string;
  toolCallId: string;
  state: "input-streaming" | "input-available" | "output-available" | "output-error";
  input?: unknown;
  output?: unknown;
  errorText?: string;
};

/** True when the scroll position is within `slack` px of the bottom (the reader is following the stream). */
export function isNearBottom(el: { scrollTop: number; scrollHeight: number; clientHeight: number }, slack = 80): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= slack;
}

export function toolNameOf(part: { type: string }): string | null {
  return part.type.startsWith("tool-") ? part.type.slice("tool-".length) : null;
}

/** Human label for a tool call while it runs or after it returns. */
export function describeToolCall(name: string, part: ToolPart): string {
  const input = (part.input ?? {}) as Record<string, unknown>;
  const output = part.output as Record<string, unknown> | undefined;
  const window = typeof input.windowMinutes === "number" ? ` over ${input.windowMinutes} min` : "";
  switch (name) {
    case "listDevices": return output ? `Listed ${(output.count as number) ?? 0} device${output.count === 1 ? "" : "s"}` : "Listing devices…";
    case "getDeviceSamples": {
      const device = output?.device as { name?: string } | undefined;
      return output ? `Loaded samples for ${device?.name ?? "device"}${window}` : `Loading device samples${window}…`;
    }
    case "getDeviceUptime": {
      const device = output?.device as { name?: string } | undefined;
      return output ? `Uptime of ${device?.name ?? "device"}${window}: ${output.uptimePercent === null ? "no samples" : `${output.uptimePercent}%`}` : `Computing uptime${window}…`;
    }
    case "listRecentAlerts": return output ? `Found ${(output.count as number) ?? 0} alert${output.count === 1 ? "" : "s"}${window}` : `Looking up alerts${window}…`;
    case "getErrorSummary": return output ? `${(output.totalOccurrences as number) ?? 0} error occurrences${window}` : `Summarising errors${window}…`;
    case "listAnomalies": return output ? `Found ${(output.count as number) ?? 0} anomal${output.count === 1 ? "y" : "ies"}${window}` : `Checking anomalies${window}…`;
    default: return output ? `${name} finished` : `${name}…`;
  }
}

function ToolCard({ part }: { part: ToolPart }) {
  const name = toolNameOf(part) ?? "tool";
  const output = part.output as Record<string, unknown> | undefined;
  const failed = part.state === "output-error" || (output && typeof output.error === "string");
  const deviceId = name === "getDeviceSamples" && output && !failed ? ((output.device as { id?: string } | undefined)?.id ?? null) : null;
  return (
    <div className="my-2 rounded border border-border bg-muted/40 p-2 text-xs" data-testid="tool-card" data-tool={name} data-state={part.state}>
      <div className="flex items-center gap-2">
        <span aria-hidden className={`inline-block h-2 w-2 rounded-full ${failed ? "bg-red-500" : part.state === "output-available" ? "bg-emerald-500" : "animate-pulse bg-amber-500"}`} />
        <span className="font-mono">{name}</span>
        <span className="text-muted-foreground">{failed ? (part.errorText ?? (output?.error as string) ?? "failed") : describeToolCall(name, part)}</span>
      </div>
      {deviceId && <div className="mt-2"><DeviceSparkline deviceId={deviceId} /></div>}
    </div>
  );
}

export function MessageBubble({ message }: { message: UIMessage }) {
  const mine = message.role === "user";
  return (
    <div className={`flex ${mine ? "justify-end" : "justify-start"}`} data-role={message.role}>
      <div className={`max-w-[85%] rounded-lg px-3 py-2 text-sm ${mine ? "bg-foreground text-background" : "border border-border"}`}>
        {message.parts.map((part, i) => {
          if (part.type === "text") return <p key={i} className="whitespace-pre-wrap">{part.text}</p>;
          if (part.type.startsWith("tool-") || part.type === "dynamic-tool") return <ToolCard key={i} part={part as unknown as ToolPart} />;
          return null;
        })}
      </div>
    </div>
  );
}

export function AssistantPanel({ status, api = "/api/ai/chat" }: { status: AiStatus; api?: string }) {
  const [input, setInput] = useState("");
  const transportRef = useRef(new DefaultChatTransport({ api }));
  const { messages, sendMessage, status: chatStatus, error, stop, setMessages } = useChat({ transport: transportRef.current });
  const bottomRef = useRef<HTMLDivElement>(null);
  const transcriptRef = useRef<HTMLDivElement>(null);
  // Follow the stream only while the reader is already at the bottom; scrolling up to re-read
  // an earlier answer must not be yanked back on every token.
  const stickToBottomRef = useRef(true);
  const busy = chatStatus === "submitted" || chatStatus === "streaming";

  useEffect(() => {
    if (!stickToBottomRef.current) return;
    const el = bottomRef.current;
    if (el && typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "end" });
  }, [messages]);

  function onTranscriptScroll() {
    const el = transcriptRef.current;
    if (!el) return;
    stickToBottomRef.current = isNearBottom(el);
  }

  function ask(text: string) {
    // A new question always jumps to the bottom so the reader sees the reply start.
    stickToBottomRef.current = true;
    void sendMessage({ text });
  }

  function submit(e?: FormEvent) {
    e?.preventDefault();
    const text = input.trim();
    if (!text || busy || !status.configured) return;
    setInput("");
    ask(text);
  }

  return (
    <div className="flex h-[calc(100vh-10rem)] min-h-[28rem] flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold">
          Assistant{" "}
          <span className="ml-2 align-middle text-xs font-normal text-muted-foreground" data-testid="ai-status">
            {status.configured ? `${status.model} via ${status.provider}` : "not configured"}
          </span>
        </h1>
        <div className="flex gap-2">
          {busy && <button className={buttonClass} onClick={() => stop()}>Stop</button>}
          <button className={buttonClass} disabled={busy || messages.length === 0} onClick={() => setMessages([])}>Clear</button>
        </div>
      </div>
      <p className="text-sm text-muted-foreground">
        Ask about device status, latency, anomalies, alerts and application errors in this project. Answers come from live tool calls shown inline; the model only sees names and numbers, never credentials.
        {status.anomalyScan !== "ok" && <> Anomaly scan is not running, so anomaly questions will come back empty until <code>pnpm --filter api anomaly-scan</code> starts.</>}
      </p>
      {!status.configured && (
        <p role="alert" className="rounded border border-amber-500 p-4" data-testid="ai-unconfigured">
          No AI endpoint configured. Set <code>NETPULSE_AI_BASE_URL</code> and <code>NETPULSE_AI_MODEL</code> on the API (for example a local Ollama at <code>http://127.0.0.1:11434/v1</code> with <code>qwen2.5:7b</code>) and restart it.
          See <Link className="underline" href="/docs">docs</Link>.
        </p>
      )}
      <div ref={transcriptRef} onScroll={onTranscriptScroll} className="flex-1 space-y-3 overflow-y-auto rounded border border-border p-4" data-testid="transcript">
        {messages.length === 0 && (
          <div className="space-y-2">
            <p className="text-sm text-muted-foreground">Try one of these:</p>
            <div className="flex flex-wrap gap-2">
              {SUGGESTED_PROMPTS.map((prompt) => (
                <button key={prompt} type="button" className={`${buttonClass} text-sm`} disabled={busy || !status.configured} onClick={() => { setInput(""); ask(prompt); }}>
                  {prompt}
                </button>
              ))}
            </div>
          </div>
        )}
        {messages.map((m) => <MessageBubble key={m.id} message={m} />)}
        {busy && <p className="text-xs text-muted-foreground" data-testid="thinking">{chatStatus === "submitted" ? "Thinking…" : "Answering…"}</p>}
        {error && <p role="alert" className="text-sm text-red-600">{error.message || "The assistant request failed."}</p>}
        <div ref={bottomRef} />
      </div>
      <form className="flex gap-2" onSubmit={submit}>
        <input
          className="flex-1 rounded border border-border bg-background px-3 py-2"
          placeholder={status.configured ? "Ask about your network…" : "Configure an AI endpoint to chat"}
          value={input}
          disabled={!status.configured || busy}
          onChange={(e) => setInput(e.target.value)}
          aria-label="Message"
          maxLength={4000}
        />
        <button className={buttonClass} type="submit" disabled={!status.configured || busy || !input.trim()}>Send</button>
      </form>
    </div>
  );
}
