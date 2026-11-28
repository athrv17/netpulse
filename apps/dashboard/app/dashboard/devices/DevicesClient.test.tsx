import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
const { action, stream } = vi.hoisted(() => ({ action: vi.fn(), stream: { status: "live" as string, onSample: null as null | ((e: unknown) => void) } }));
vi.mock("./actions", () => ({ deviceAction: action }));
vi.mock("../anomalies/actions", () => ({ anomalyAction: vi.fn(async () => ({ windowMinutes: 1440, scan: "ok", anomalies: [] })) }));
vi.mock("@/lib/use-device-stream", () => ({
  useDeviceStream: ({ onSample }: { onSample: (e: unknown) => void }) => { stream.onSample = onSample; return stream.status; },
}));
vi.mock("./DeviceSparkline", () => ({ DeviceSparkline: ({ deviceId }: { deviceId: string }) => <div data-testid="device-sparkline">chart:{deviceId}</div> }));
import { DevicesClient, applySampleEvent } from "./DevicesClient";
import type { DevicePublic } from "@/lib/devices";
import { act } from "@testing-library/react";

const base: DevicePublic = {
  id: "11111111-1111-4111-8111-111111111111", name: "core-sw-01", host: "10.0.0.1", type: "SWITCH", snmp_version: "V2C", snmp_port: 161,
  enabled: true, poll_interval_seconds: 30, latency_tcp_port: null, next_poll_at: null, last_sample_at: "2026-11-28T10:00:00.000Z",
  last_reachable: true, last_latency_ms: 2.345, last_error: null, created_at: "2026-11-28T09:00:00.000Z", updated_at: "2026-11-28T09:00:00.000Z",
};
const down: DevicePublic = { ...base, id: "22222222-2222-4222-8222-222222222222", name: "ap-lobby", type: "AP", host: "10.0.0.2", last_reachable: false, last_latency_ms: null, last_error: "snmp: timeout" };
const fresh: DevicePublic = { ...base, id: "33333333-3333-4333-8333-333333333333", name: "db-01", type: "SERVER", host: "10.0.0.3", last_reachable: null, last_sample_at: null, last_latency_ms: null };

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe("Devices dashboard", () => {
  it("renders the table with status dots, latency and an up count; viewers get no write controls", () => {
    render(<DevicesClient initial={{ devices: [base, down, fresh], canEdit: false, poller: "ok", limit: 25 }} refreshMs={0} />);
    expect(screen.getByText("core-sw-01")).toBeTruthy();
    expect(screen.getByText("Access point")).toBeTruthy();
    expect(screen.getByText("Up")).toBeTruthy();
    expect(screen.getByText("Down")).toBeTruthy();
    expect(screen.getByText("Pending")).toBeTruthy();
    expect(screen.getByText("2.3 ms")).toBeTruthy();
    expect(screen.getByText("snmp: timeout")).toBeTruthy();
    expect(screen.getByTestId("devices-up").textContent).toBe("1");
    expect(screen.queryByRole("button", { name: "Add device" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Poll now" })).toBeNull();
  });

  it("shows the poller warning when stale", () => {
    render(<DevicesClient initial={{ devices: [], canEdit: false, poller: "unavailable", limit: null }} refreshMs={0} />);
    expect(screen.getByRole("alert").textContent).toContain("poller is not running");
  });

  it("expands a row to show the chart and opens the highlighted device by default", () => {
    render(<DevicesClient initial={{ devices: [base, down], canEdit: false, poller: "ok", limit: null }} highlight={down.id} refreshMs={0} />);
    expect(screen.getByTestId("device-sparkline").textContent).toBe(`chart:${down.id}`);
    fireEvent.click(screen.getAllByRole("button", { name: "Chart" })[0]!);
    expect(screen.getByTestId("device-sparkline").textContent).toBe(`chart:${base.id}`);
  });

  it("validates the add form client-side and posts the payload with the secret", async () => {
    action.mockResolvedValue({ devices: [base], canEdit: true, poller: "ok", limit: 25 });
    render(<DevicesClient initial={{ devices: [], canEdit: true, poller: "ok", limit: 25 }} refreshMs={0} />);
    fireEvent.click(screen.getByRole("button", { name: "Add device" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "core-sw-01" } });
    fireEvent.change(screen.getByLabelText("Host (IP or DNS name)"), { target: { value: "10.0.0.1" } });
    fireEvent.submit(screen.getByRole("form", { name: "Add device" }));
    expect(screen.getByRole("alert").textContent).toContain("Community string is required");
    expect(action).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Community string"), { target: { value: "public" } });
    fireEvent.submit(screen.getByRole("form", { name: "Add device" }));
    await waitFor(() => expect(action).toHaveBeenCalledWith("POST", "", "", expect.objectContaining({ name: "core-sw-01", host: "10.0.0.1", community: "public", snmpVersion: "V2C", snmpPort: 161, pollIntervalSeconds: 30 })));
    await waitFor(() => expect(screen.getByText("core-sw-01")).toBeTruthy());
  });

  it("editing without touching the secret omits credentials from the patch", async () => {
    action.mockResolvedValue({ devices: [base], canEdit: true, poller: "ok", limit: 25 });
    render(<DevicesClient initial={{ devices: [base], canEdit: true, poller: "ok", limit: 25 }} refreshMs={0} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "core-sw-renamed" } });
    fireEvent.submit(screen.getByRole("form", { name: "Edit device" }));
    await waitFor(() => expect(action).toHaveBeenCalledWith("PATCH", base.id, "", expect.objectContaining({ name: "core-sw-renamed" })));
    const payload = action.mock.calls.find((c) => c[0] === "PATCH")![3] as Record<string, unknown>;
    expect(payload).not.toHaveProperty("community");
    expect(payload).not.toHaveProperty("v3");
  });

  it("poll now, disable and delete call the matching actions", async () => {
    action.mockResolvedValue({ devices: [base], canEdit: true, poller: "ok", limit: 25 });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<DevicesClient initial={{ devices: [base], canEdit: true, poller: "ok", limit: 25 }} refreshMs={0} />);
    fireEvent.click(screen.getByRole("button", { name: "Poll now" }));
    await waitFor(() => expect(action).toHaveBeenCalledWith("POST", base.id, "poll-now"));
    fireEvent.click(screen.getByRole("button", { name: "Disable" }));
    await waitFor(() => expect(action).toHaveBeenCalledWith("PATCH", base.id, "", { enabled: false }));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(action).toHaveBeenCalledWith("DELETE", base.id));
  });

  it("applies live sample frames to the table, shows the feed status and clears a stale poller banner", () => {
    render(<DevicesClient initial={{ devices: [base], canEdit: false, poller: "unavailable", limit: null }} refreshMs={0} />);
    expect(screen.getByTestId("stream-status").textContent).toBe("live");
    expect(screen.getByRole("alert").textContent).toContain("poller is not running");
    expect(screen.getByText("Up")).toBeTruthy();
    act(() => stream.onSample!({ type: "device.sample", projectId: "p", deviceId: base.id, ts: "2026-11-28T11:00:00.000Z", reachable: false, latencyMs: null, packetLossPct: 100, error: "snmp: timeout" }));
    expect(screen.getByText("Down")).toBeTruthy();
    expect(screen.getByText("snmp: timeout")).toBeTruthy();
    expect(screen.getByTestId("devices-up").textContent).toBe("0");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("ignores stale frames older than the row and unknown devices", () => {
    const stale = { type: "device.sample" as const, projectId: "p", deviceId: base.id, ts: "2026-11-28T09:00:00.000Z", reachable: false, latencyMs: null, packetLossPct: 100, error: null };
    expect(applySampleEvent([base], stale)).toEqual([base]);
    expect(applySampleEvent([base], { ...stale, deviceId: "nope" })).toEqual([base]);
    const fresh = { ...stale, ts: "2026-11-28T12:00:00.000Z", latencyMs: 9 };
    expect(applySampleEvent([base], fresh)[0]).toMatchObject({ last_reachable: false, last_latency_ms: 9, last_sample_at: fresh.ts });
  });

  it("lists interfaces from the latest SNMP walk", async () => {
    action.mockResolvedValue({ ts: "2026-11-28T10:00:00.000Z", interfaces: { "2": "down", "1": "up" } });
    render(<DevicesClient initial={{ devices: [base], canEdit: false, poller: "ok", limit: null }} refreshMs={0} />);
    fireEvent.click(screen.getByRole("button", { name: "Interfaces" }));
    await waitFor(() => expect(screen.getByText("up")).toBeTruthy());
    const items = screen.getAllByRole("listitem").map((li) => li.textContent);
    expect(items).toEqual(["if 1: up", "if 2: down"]);
  });
});
