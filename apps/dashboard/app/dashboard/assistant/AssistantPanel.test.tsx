import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
const chat = vi.hoisted(() => ({
  state: { messages: [] as unknown[], status: "ready" as string, error: undefined as Error | undefined },
  sendMessage: vi.fn(), stop: vi.fn(), setMessages: vi.fn(),
}));
vi.mock("@ai-sdk/react", () => ({
  useChat: () => ({ messages: chat.state.messages, status: chat.state.status, error: chat.state.error, sendMessage: chat.sendMessage, stop: chat.stop, setMessages: chat.setMessages }),
}));
vi.mock("../devices/DeviceSparkline", () => ({ DeviceSparkline: ({ deviceId }: { deviceId: string }) => <div data-testid="device-sparkline">chart:{deviceId}</div> }));
import { AssistantPanel, describeToolCall, isNearBottom, SUGGESTED_PROMPTS, toolNameOf } from "./AssistantPanel";

const ready = { configured: true, model: "qwen2.5:7b", provider: "127.0.0.1:11434", anomalyScan: "ok" as const };

afterEach(() => { cleanup(); vi.clearAllMocks(); chat.state.messages = []; chat.state.status = "ready"; chat.state.error = undefined; });

describe("AssistantPanel", () => {
  it("shows the model, suggested prompts, and sends typed questions", () => {
    render(<AssistantPanel status={ready} />);
    expect(screen.getByTestId("ai-status").textContent).toBe("qwen2.5:7b via 127.0.0.1:11434");
    for (const prompt of SUGGESTED_PROMPTS) expect(screen.getByText(prompt)).toBeTruthy();
    const input = screen.getByLabelText("Message") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "  which devices are down?  " } });
    fireEvent.submit(input.closest("form")!);
    expect(chat.sendMessage).toHaveBeenCalledWith({ text: "which devices are down?" });
    expect(input.value).toBe("");
    fireEvent.click(screen.getByText(SUGGESTED_PROMPTS[0]!));
    expect(chat.sendMessage).toHaveBeenLastCalledWith({ text: SUGGESTED_PROMPTS[0] });
  });

  it("disables everything and explains when no endpoint is configured", () => {
    render(<AssistantPanel status={{ configured: false, model: null, provider: null, anomalyScan: "unavailable" }} />);
    expect(screen.getByTestId("ai-unconfigured").textContent).toContain("NETPULSE_AI_BASE_URL");
    expect((screen.getByLabelText("Message") as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(screen.getByText(SUGGESTED_PROMPTS[1]!));
    expect(chat.sendMessage).not.toHaveBeenCalled();
    expect(screen.getByText(/Anomaly scan is not running/).textContent).toContain("anomaly-scan");
  });

  it("renders text and tool parts, including an inline sparkline for device samples", () => {
    chat.state.messages = [
      { id: "u1", role: "user", parts: [{ type: "text", text: "is core slow?" }] },
      { id: "a1", role: "assistant", parts: [
        { type: "step-start" },
        { type: "tool-listDevices", toolCallId: "c1", state: "output-available", input: {}, output: { count: 2, devices: [] } },
        { type: "tool-getDeviceSamples", toolCallId: "c2", state: "output-available", input: { deviceId: "d1", windowMinutes: 60 }, output: { device: { id: "d1", name: "core-sw-01" }, points: [] } },
        { type: "tool-getDeviceUptime", toolCallId: "c3", state: "input-available", input: { deviceId: "d1" } },
        { type: "tool-listAnomalies", toolCallId: "c4", state: "output-error", errorText: "boom" },
        { type: "text", text: "core-sw-01 latency rose to 400 ms at 11:30 UTC." },
      ] },
    ];
    chat.state.status = "streaming";
    render(<AssistantPanel status={ready} />);
    expect(screen.getByText("is core slow?")).toBeTruthy();
    expect(screen.getByText("core-sw-01 latency rose to 400 ms at 11:30 UTC.")).toBeTruthy();
    const cards = screen.getAllByTestId("tool-card");
    expect(cards.map((c) => c.getAttribute("data-tool"))).toEqual(["listDevices", "getDeviceSamples", "getDeviceUptime", "listAnomalies"]);
    expect(cards[0]!.textContent).toContain("Listed 2 devices");
    expect(cards[1]!.textContent).toContain("Loaded samples for core-sw-01 over 60 min");
    expect(screen.getByTestId("device-sparkline").textContent).toBe("chart:d1");
    expect(cards[2]!.textContent).toContain("Computing uptime…");
    expect(cards[3]!.textContent).toContain("boom");
    expect(screen.getByTestId("thinking").textContent).toBe("Answering…");
    fireEvent.click(screen.getByText("Stop"));
    expect(chat.stop).toHaveBeenCalled();
  });

  it("shows errors and clears the transcript", () => {
    chat.state.messages = [{ id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] }];
    chat.state.error = new Error("upstream 503");
    render(<AssistantPanel status={ready} />);
    expect(screen.getByRole("alert").textContent).toContain("upstream 503");
    fireEvent.click(screen.getByText("Clear"));
    expect(chat.setMessages).toHaveBeenCalledWith([]);
  });

  it("only follows the stream while the reader is at the bottom", () => {
    expect(isNearBottom({ scrollTop: 920, scrollHeight: 1000, clientHeight: 80 })).toBe(true);
    expect(isNearBottom({ scrollTop: 900, scrollHeight: 1000, clientHeight: 80 })).toBe(true);
    expect(isNearBottom({ scrollTop: 100, scrollHeight: 1000, clientHeight: 80 })).toBe(false);
    chat.state.messages = [{ id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] }];
    const { rerender } = render(<AssistantPanel status={ready} />);
    const transcript = screen.getByTestId("transcript");
    const scrolled: string[] = [];
    Object.defineProperty(transcript, "scrollHeight", { value: 1000, configurable: true });
    Object.defineProperty(transcript, "clientHeight", { value: 80, configurable: true });
    const bottom = transcript.lastElementChild as HTMLElement;
    bottom.scrollIntoView = () => { scrolled.push("bottom"); };
    // Reader scrolls up: streaming updates must not pull them back.
    transcript.scrollTop = 100;
    fireEvent.scroll(transcript);
    chat.state.messages = [...chat.state.messages, { id: "a1", role: "assistant", parts: [{ type: "text", text: "streaming…" }] }];
    rerender(<AssistantPanel status={ready} />);
    expect(scrolled).toEqual([]);
    // Reader returns to the bottom: following resumes on the next change.
    transcript.scrollTop = 920;
    fireEvent.scroll(transcript);
    chat.state.messages = [...chat.state.messages, { id: "a2", role: "assistant", parts: [{ type: "text", text: "more" }] }];
    rerender(<AssistantPanel status={ready} />);
    expect(scrolled.length).toBeGreaterThan(0);
  });

  it("tool helpers", () => {
    expect(toolNameOf({ type: "tool-listDevices" })).toBe("listDevices");
    expect(toolNameOf({ type: "text" })).toBeNull();
    expect(describeToolCall("getDeviceUptime", { type: "tool-getDeviceUptime", toolCallId: "x", state: "output-available", input: { windowMinutes: 1440 }, output: { device: { name: "ap" }, uptimePercent: 99.5 } })).toBe("Uptime of ap over 1440 min: 99.5%");
    expect(describeToolCall("listRecentAlerts", { type: "tool-listRecentAlerts", toolCallId: "x", state: "input-available" })).toBe("Looking up alerts…");
  });
});
