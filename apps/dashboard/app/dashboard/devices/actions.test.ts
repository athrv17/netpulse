import { beforeEach, describe, expect, it, vi } from "vitest";
import { dashboardApiFetch } from "@/lib/dashboard-api";
import { deviceAction } from "./actions";

vi.mock("@/lib/dashboard-api", () => ({ dashboardApiFetch: vi.fn() }));
const id = "12345678-1234-1234-1234-123456789abc";

beforeEach(() => {
  vi.mocked(dashboardApiFetch).mockReset();
  vi.mocked(dashboardApiFetch).mockImplementation(async () => new Response("{}"));
});

describe("device action API paths", () => {
  it.each(["", "samples", "interfaces", "poll-now"])("uses the fixed suffix for %s", async (action) => {
    await deviceAction("GET", id.toUpperCase(), action);
    expect(dashboardApiFetch).toHaveBeenCalledWith(`/api/project/devices/${id}${action ? `/${action}` : ""}`, expect.objectContaining({ method: "GET" }));
  });

  it("supports collection requests and query strings", async () => {
    await deviceAction("GET");
    expect(dashboardApiFetch).toHaveBeenCalledWith("/api/project/devices", expect.anything());
    await deviceAction("GET", id, "samples", undefined, { bucket: "300", from: "2026-01-01T00:00:00.000Z" });
    expect(dashboardApiFetch).toHaveBeenLastCalledWith(`/api/project/devices/${id}/samples?bucket=300&from=2026-01-01T00%3A00%3A00.000Z`, expect.anything());
  });

  it.each(["-".repeat(36), `${id}/..`, `${id}?q=x`, "https://evil.example", "../other"])("rejects invalid device %s before fetching", async (value) => {
    await expect(deviceAction("DELETE", value)).rejects.toThrow("Invalid device");
    expect(dashboardApiFetch).not.toHaveBeenCalled();
  });

  it.each(["../samples", "poll-now?x=1", "constructor"])("rejects invalid action %s before fetching", async (action) => {
    await expect(deviceAction("POST", id, action)).rejects.toThrow("Invalid action");
    expect(dashboardApiFetch).not.toHaveBeenCalled();
  });

  it("requires a device for resource actions", async () => {
    await expect(deviceAction("POST", "", "poll-now")).rejects.toThrow("Invalid device");
    expect(dashboardApiFetch).not.toHaveBeenCalled();
  });

  it("sends JSON bodies and surfaces API errors", async () => {
    await deviceAction("POST", "", "", { name: "sw" });
    expect(dashboardApiFetch).toHaveBeenCalledWith("/api/project/devices", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "sw" }), cache: "no-store",
    });
    vi.mocked(dashboardApiFetch).mockImplementationOnce(async () => new Response(JSON.stringify({ error: "Device plan limit reached" }), { status: 409 }));
    await expect(deviceAction("POST", "", "", {})).rejects.toThrow("Device plan limit reached");
  });
});
