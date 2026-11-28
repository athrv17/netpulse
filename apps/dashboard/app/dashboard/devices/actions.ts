"use server";
import { dashboardApiFetch } from "@/lib/dashboard-api";
import { parseDashboardApiResourceId } from "@/lib/dashboard-api-url";

export type DeviceActionKind = "" | "samples" | "interfaces" | "poll-now";

export async function deviceAction(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  id = "",
  action: DeviceActionKind | string = "",
  body?: unknown,
  query?: Record<string, string>
) {
  const deviceId = id ? parseDashboardApiResourceId(id) : null;
  if (id && !deviceId) throw new Error("Invalid device");
  let suffix: string;
  switch (action) {
    case "": suffix = ""; break;
    case "samples": suffix = "/samples"; break;
    case "interfaces": suffix = "/interfaces"; break;
    case "poll-now": suffix = "/poll-now"; break;
    default: throw new Error("Invalid action");
  }
  if (suffix && !deviceId) throw new Error("Invalid device");
  const search = query ? `?${new URLSearchParams(query).toString()}` : "";
  const response = await dashboardApiFetch(`/api/project/devices${deviceId ? `/${encodeURIComponent(deviceId)}` : ""}${suffix}${search}`, {
    method,
    ...(body !== undefined ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
    cache: "no-store",
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? "Device request failed");
  return data;
}
