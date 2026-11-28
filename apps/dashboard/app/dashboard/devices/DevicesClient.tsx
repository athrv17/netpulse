"use client";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useDeviceStream, type DeviceSampleEvent } from "@/lib/use-device-stream";
import {
  buildDevicePayload,
  deviceStatus,
  deviceTypeLabel,
  draftFromDevice,
  emptyDeviceDraft,
  formatLatency,
  type DeviceFormDraft,
  type DevicePublic,
  type DevicesResponse,
  type DeviceStatus,
} from "@/lib/devices";
import { deviceAction } from "./actions";
import { anomalyAction } from "../anomalies/actions";
import { anomalyCountsByDevice } from "@/lib/anomalies";
import { DeviceForm } from "./DeviceForm";
import { DeviceSparkline } from "./DeviceSparkline";
import { AnomalyBadge } from "./AnomalyBadge";

const buttonClass = "rounded border border-border px-3 py-2 hover:bg-muted disabled:opacity-50";
const date = (value: string | null) => (value ? new Date(value).toLocaleString() : "—");
const REFRESH_MS = 30_000;

const STATUS: Record<DeviceStatus, { label: string; dot: string }> = {
  up: { label: "Up", dot: "bg-emerald-500" },
  down: { label: "Down", dot: "bg-red-500" },
  pending: { label: "Pending", dot: "bg-slate-400" },
  disabled: { label: "Disabled", dot: "bg-slate-300" },
};

export function StatusDot({ device }: { device: Pick<DevicePublic, "enabled" | "last_reachable"> }) {
  const status = deviceStatus(device);
  return (
    <span className="inline-flex items-center gap-2" data-status={status}>
      <span aria-hidden className={`inline-block h-2.5 w-2.5 rounded-full ${STATUS[status].dot}`} />
      {STATUS[status].label}
    </span>
  );
}

type Props = { initial: DevicesResponse; highlight?: string | null; refreshMs?: number; live?: boolean };

/** Merge a live sample into the table row without waiting for the next full refresh. */
export function applySampleEvent(devices: DevicePublic[], event: DeviceSampleEvent): DevicePublic[] {
  let changed = false;
  const next = devices.map((d) => {
    if (d.id !== event.deviceId) return d;
    if (d.last_sample_at && new Date(d.last_sample_at).getTime() > new Date(event.ts).getTime()) return d;
    changed = true;
    return { ...d, last_sample_at: event.ts, last_reachable: event.reachable, last_latency_ms: event.latencyMs, last_error: event.error };
  });
  return changed ? next : devices;
}

export function DevicesClient({ initial, highlight = null, refreshMs = REFRESH_MS, live = true }: Props) {
  const [data, setData] = useState(initial);
  const [draft, setDraft] = useState<DeviceFormDraft>(emptyDeviceDraft);
  const [editing, setEditing] = useState<string | null>(null);
  const [form, setForm] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(highlight);
  const [interfaces, setInterfaces] = useState<{ id: string; ts: string | null; rows: Array<[string, string]> } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [anomalyCounts, setAnomalyCounts] = useState<Record<string, number>>({});

  // Anomaly badges are decoration: a failure here must never break the devices table.
  useEffect(() => {
    let cancelled = false;
    anomalyAction(24 * 60, 200)
      .then((r) => { if (!cancelled) setAnomalyCounts(anomalyCountsByDevice(r.anomalies)); })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, []);

  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    try { await fn(); } catch (e) { setError(e instanceof Error ? e.message : "Request failed"); } finally { setBusy(false); }
  }
  async function refresh() {
    const updated = (await deviceAction("GET")) as DevicesResponse;
    setData(updated);
  }
  const onSample = useCallback((event: DeviceSampleEvent) => {
    setData((current) => {
      const devices = applySampleEvent(current.devices, event);
      // A live frame proves the poller is running even if the page loaded while its heartbeat was stale.
      if (devices === current.devices && current.poller === "ok") return current;
      return { ...current, devices, poller: "ok" };
    });
  }, []);
  const stream = useDeviceStream({ enabled: live, onSample });
  // Poll only while the live feed is down; a healthy socket already pushes every sample.
  useEffect(() => {
    if (refreshMs <= 0 || stream === "live") return;
    const timer = setInterval(() => { deviceAction("GET").then((d) => setData(d as DevicesResponse)).catch(() => undefined); }, refreshMs);
    return () => clearInterval(timer);
  }, [refreshMs, stream]);

  function openForm(device?: DevicePublic) {
    setEditing(device?.id ?? null);
    setDraft(device ? draftFromDevice(device) : emptyDeviceDraft);
    setForm(true);
  }
  function submit() {
    const built = buildDevicePayload(draft, editing ? "edit" : "create");
    if (!built.ok) { setError(built.error); return; }
    run(async () => {
      await deviceAction(editing ? "PATCH" : "POST", editing ?? "", "", built.payload);
      setForm(false);
      await refresh();
    });
  }

  const up = data.devices.filter((d) => d.enabled && d.last_reachable === true).length;
  const enabled = data.devices.filter((d) => d.enabled).length;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold">Devices <span className="ml-2 align-middle text-xs font-normal text-muted-foreground" data-testid="stream-status">{stream === "live" ? "live" : stream === "connecting" ? "connecting…" : stream === "offline" ? "live feed offline, polling" : ""}</span></h1>
        <div className="flex gap-2">
          <button className={buttonClass} disabled={busy} onClick={() => run(refresh)}>Refresh</button>
          {data.canEdit && <button className={buttonClass} disabled={busy || (data.limit !== null && data.devices.length >= data.limit)} onClick={() => openForm()}>Add device</button>}
        </div>
      </div>
      <p>
        Switches, access points and servers polled over SNMP. <span data-testid="devices-up">{up}</span> of {enabled} enabled devices up.
        {data.limit !== null && <> {data.devices.length}/{data.limit} devices used.</>} <Link className="underline" href="/dashboard/alerts">Alert on outages</Link>
      </p>
      {data.poller !== "ok" && <p role="alert" className="rounded border border-amber-500 p-4">The device poller is not running or is stale. Status and latency will not update until <code>pnpm --filter api device-poller</code> is running.</p>}
      {error && <p role="alert" className="text-red-600">{error}</p>}
      {form && <DeviceForm draft={draft} mode={editing ? "edit" : "create"} busy={busy} onChange={setDraft} onSubmit={submit} onCancel={() => setForm(false)} />}
      {!data.devices.length && <p>No devices yet. Add a switch, access point or server to start polling.</p>}
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead><tr>{["Name", "Type", "Host", "Status", "Latency", "Last seen", "Actions"].map((h) => <th className="p-3" key={h}>{h}</th>)}</tr></thead>
          <tbody>
            {data.devices.map((d) => (
              <DeviceRows key={d.id} device={d} expanded={expanded === d.id} highlighted={highlight === d.id} canEdit={data.canEdit} busy={busy} anomalies={anomalyCounts[d.id] ?? 0}
                onToggle={() => setExpanded(expanded === d.id ? null : d.id)}
                onEdit={() => openForm(d)}
                onPollNow={() => run(async () => { await deviceAction("POST", d.id, "poll-now"); await refresh(); })}
                onToggleEnabled={() => run(async () => { await deviceAction("PATCH", d.id, "", { enabled: !d.enabled }); await refresh(); })}
                onDelete={() => { if (window.confirm(`Delete ${d.name}? Its sample history is removed too.`)) run(async () => { await deviceAction("DELETE", d.id); await refresh(); }); }}
                onInterfaces={() => run(async () => {
                  const result = await deviceAction("GET", d.id, "interfaces");
                  setInterfaces({ id: d.id, ts: result.ts, rows: Object.entries(result.interfaces as Record<string, string>).sort((a, b) => Number(a[0]) - Number(b[0])) });
                })}
              />
            ))}
          </tbody>
        </table>
      </div>
      {interfaces && (
        <section className="space-y-2">
          <h2 className="text-lg font-semibold">Interfaces: {data.devices.find((d) => d.id === interfaces.id)?.name}</h2>
          <button className={buttonClass} onClick={() => setInterfaces(null)}>Close</button>
          {interfaces.rows.length ? (
            <ul className="grid gap-1 sm:grid-cols-3">{interfaces.rows.map(([index, status]) => <li key={index} className="rounded border border-border px-2 py-1">if {index}: <span className={status === "up" ? "text-emerald-600" : "text-red-600"}>{status}</span></li>)}</ul>
          ) : <p>No interface data yet{interfaces.ts ? "" : " (waiting for the first SNMP poll)"}.</p>}
        </section>
      )}
    </div>
  );
}

type RowProps = {
  device: DevicePublic;
  expanded: boolean;
  highlighted: boolean;
  canEdit: boolean;
  busy: boolean;
  anomalies: number;
  onToggle: () => void;
  onEdit: () => void;
  onPollNow: () => void;
  onToggleEnabled: () => void;
  onDelete: () => void;
  onInterfaces: () => void;
};

function DeviceRows({ device: d, expanded, highlighted, canEdit, busy, anomalies, onToggle, onEdit, onPollNow, onToggleEnabled, onDelete, onInterfaces }: RowProps) {
  return (
    <>
      <tr className={`border-t border-border ${highlighted ? "bg-amber-50 dark:bg-amber-950/30" : ""}`} data-device-id={d.id}>
        <td className="p-3 font-medium">{d.name}<AnomalyBadge count={anomalies} deviceId={d.id} /></td>
        <td className="p-3">{deviceTypeLabel(d.type)}</td>
        <td className="p-3 font-mono text-xs">{d.host}{d.snmp_port !== 161 ? `:${d.snmp_port}` : ""}</td>
        <td className="p-3"><StatusDot device={d} />{d.last_error && !d.last_reachable && <span className="block max-w-xs truncate text-xs text-muted-foreground" title={d.last_error}>{d.last_error}</span>}</td>
        <td className="p-3">{formatLatency(d.last_latency_ms)}</td>
        <td className="p-3">{date(d.last_sample_at)}</td>
        <td className="flex flex-wrap gap-2 p-3">
          <button className={buttonClass} onClick={onToggle} aria-expanded={expanded}>{expanded ? "Hide chart" : "Chart"}</button>
          <button className={buttonClass} disabled={busy} onClick={onInterfaces}>Interfaces</button>
          {canEdit && <>
            <button className={buttonClass} disabled={busy || !d.enabled} onClick={onPollNow}>Poll now</button>
            <button className={buttonClass} disabled={busy} onClick={onEdit}>Edit</button>
            <button className={buttonClass} disabled={busy} onClick={onToggleEnabled}>{d.enabled ? "Disable" : "Enable"}</button>
            <button className={buttonClass} disabled={busy} onClick={onDelete}>Delete</button>
          </>}
        </td>
      </tr>
      {expanded && <tr className="border-t border-border"><td colSpan={7} className="p-3"><DeviceSparkline deviceId={d.id} /></td></tr>}
    </>
  );
}
