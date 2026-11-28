"use server";
import { dashboardApiFetch } from "@/lib/dashboard-api";
import type { AiStatus, AnomaliesResponse, IncidentSummary } from "@/lib/anomalies";

/** Anomaly rows for the current project. */
export async function anomalyAction(windowMinutes = 24 * 60, limit = 100): Promise<AnomaliesResponse> {
  const query = new URLSearchParams({ windowMinutes: String(windowMinutes), limit: String(limit) });
  const response = await dashboardApiFetch(`/api/project/anomalies?${query}`, { cache: "no-store" });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? "Anomaly request failed");
  return data as AnomaliesResponse;
}

export async function aiStatusAction(): Promise<AiStatus> {
  const response = await dashboardApiFetch("/api/ai/status", { cache: "no-store" });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? "AI status request failed");
  return data as AiStatus;
}

export async function incidentSummaryAction(windowMinutes: number): Promise<IncidentSummary> {
  const response = await dashboardApiFetch("/api/ai/incident-summary", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ windowMinutes }),
    cache: "no-store",
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? "Incident summary failed");
  return data as IncidentSummary;
}
