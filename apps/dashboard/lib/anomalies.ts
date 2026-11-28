/** Mirrors apps/api/src/routes/ai-chat.ts (anomalies + AI status + incident summary). */
export const ANOMALY_KINDS = ["LATENCY", "ERROR_RATE", "PACKET_LOSS"] as const;
export type AnomalyKind = (typeof ANOMALY_KINDS)[number];

export type AnomalyRow = {
  id: string;
  kind: AnomalyKind;
  ts: string;
  device: { id: string; name: string } | null;
  value: number;
  mean: number;
  stddev: number;
  z: number;
  summary: string | null;
  created_at: string;
};

export type AnomaliesResponse = { windowMinutes: number; scan: "ok" | "unavailable"; anomalies: AnomalyRow[] };

export type AiStatus = { configured: boolean; model: string | null; provider: string | null; anomalyScan: "ok" | "unavailable" };

export type IncidentSummary = {
  summary: string;
  windowMinutes: number;
  generatedAt: string;
  cached: boolean;
  usedModel: boolean;
  counts: { anomalies: number; alerts: number; unreachable: number };
};

export const ANOMALY_WINDOWS: Array<{ minutes: number; label: string }> = [
  { minutes: 60, label: "Last hour" },
  { minutes: 6 * 60, label: "Last 6 hours" },
  { minutes: 24 * 60, label: "Last 24 hours" },
  { minutes: 7 * 24 * 60, label: "Last 7 days" },
];

export function anomalyKindLabel(kind: AnomalyKind): string {
  switch (kind) {
    case "LATENCY": return "Latency";
    case "ERROR_RATE": return "Error rate";
    case "PACKET_LOSS": return "Packet loss";
  }
}

export function anomalyUnit(kind: AnomalyKind): string {
  switch (kind) {
    case "LATENCY": return "ms";
    case "ERROR_RATE": return "errors";
    case "PACKET_LOSS": return "%";
  }
}

export function formatAnomalyValue(kind: AnomalyKind, value: number): string {
  const rounded = Math.abs(value) >= 100 ? Math.round(value).toString() : (Math.round(value * 10) / 10).toString();
  return `${rounded} ${anomalyUnit(kind)}`;
}

/** Severity bucket for colouring: z >= 6 is severe, >= 4 high, otherwise notable. */
export function anomalySeverity(z: number): "severe" | "high" | "notable" {
  if (z >= 6) return "severe";
  if (z >= 4) return "high";
  return "notable";
}

/** Anomalies per device id in a response; project-level rows (device null) are left out. */
export function anomalyCountsByDevice(rows: AnomalyRow[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const row of rows) {
    if (!row.device) continue;
    counts[row.device.id] = (counts[row.device.id] ?? 0) + 1;
  }
  return counts;
}

/** Split a generated summary into its titled sections for display; falls back to one block. */
export function splitSummarySections(text: string): Array<{ title: string | null; body: string }> {
  const titles = ["Impact", "Timeline", "Likely cause", "Next steps"];
  const pattern = new RegExp(`^\\s*(?:#+\\s*|\\*\\*)?(${titles.join("|")})(?:\\*\\*)?\\s*:?\\s*`, "im");
  const sections: Array<{ title: string | null; body: string }> = [];
  let remaining = text.trim();
  let guard = 0;
  while (remaining && guard++ < 10) {
    const match = pattern.exec(remaining);
    if (!match || match.index === undefined) {
      sections.push({ title: sections.length ? null : null, body: remaining.trim() });
      break;
    }
    if (match.index > 0) {
      const before = remaining.slice(0, match.index).trim();
      if (before) sections.push({ title: null, body: before });
    }
    const rest = remaining.slice(match.index + match[0].length);
    const next = pattern.exec(rest);
    const body = (next && next.index !== undefined ? rest.slice(0, next.index) : rest).trim();
    sections.push({ title: match[1]!, body: body.replace(/^\*\*|\*\*$/g, "").trim() });
    remaining = next && next.index !== undefined ? rest.slice(next.index) : "";
  }
  return sections
    // A model often prefixes its own heading ("### Incident Summary"); drop heading-only untitled blocks.
    .map((s) => (s.title === null ? { ...s, body: s.body.replace(/^#+[^\S\n]*[^\n]*\n?/gm, "").trim() } : s))
    .filter((s) => s.body.length > 0);
}
