"use client";
import { useEffect, useState } from "react";
import { CartesianGrid, Line, LineChart, ReferenceArea, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import type { DeviceSamplePoint } from "@/lib/devices";
import { deviceAction } from "./actions";

type Props = { deviceId: string; hours?: number; bucketSeconds?: number };

/** Contiguous unreachable buckets become shaded bands behind the latency line. */
export function unreachableBands(points: DeviceSamplePoint[]): Array<{ from: string; to: string }> {
  const bands: Array<{ from: string; to: string }> = [];
  let start: string | null = null;
  for (let i = 0; i < points.length; i++) {
    const p = points[i]!;
    if (!p.reachable && start === null) start = p.ts;
    if (p.reachable && start !== null) {
      bands.push({ from: start, to: p.ts });
      start = null;
    }
  }
  if (start !== null) bands.push({ from: start, to: points[points.length - 1]!.ts });
  return bands;
}

const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

export function DeviceSparkline({ deviceId, hours = 24, bucketSeconds = 300 }: Props) {
  const [points, setPoints] = useState<DeviceSamplePoint[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let cancelled = false;
    const to = new Date();
    const from = new Date(to.getTime() - hours * 3600_000);
    deviceAction("GET", deviceId, "samples", undefined, { from: from.toISOString(), to: to.toISOString(), bucket: String(bucketSeconds) })
      .then((data) => { if (!cancelled) setPoints(data.points); })
      .catch((e) => { if (!cancelled) setError(e instanceof Error ? e.message : "Failed to load samples"); });
    return () => { cancelled = true; };
  }, [deviceId, hours, bucketSeconds]);
  if (error) return <p role="alert" className="text-sm text-red-600">{error}</p>;
  if (points === null) return <p className="text-sm text-muted-foreground">Loading samples…</p>;
  if (points.length === 0) return <p className="text-sm text-muted-foreground">No samples in the last {hours} hours.</p>;
  const data = points.map((p) => ({ ...p, label: time(p.ts) }));
  return (
    <div className="h-48 w-full" data-testid="device-sparkline">
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={data} margin={{ top: 8, right: 16, bottom: 0, left: 0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="currentColor" opacity={0.15} />
          <XAxis dataKey="label" tick={{ fontSize: 11 }} minTickGap={32} />
          <YAxis tick={{ fontSize: 11 }} width={44} unit=" ms" allowDecimals={false} />
          <Tooltip
            content={({ active, payload }) => {
              const p = active && payload && payload.length ? (payload[0]!.payload as DeviceSamplePoint) : null;
              if (!p) return null;
              return (
                <div className="rounded border border-border bg-background p-2 text-xs shadow">
                  <div>{new Date(p.ts).toLocaleString()}</div>
                  <div>{p.reachable ? "reachable" : "unreachable"} · {p.samples} sample{p.samples === 1 ? "" : "s"}</div>
                  <div>Latency: {p.latency_ms === null ? "—" : `${p.latency_ms.toFixed(1)} ms`}</div>
                  <div>Packet loss: {p.packet_loss_pct === null ? "—" : `${p.packet_loss_pct.toFixed(1)} %`}</div>
                </div>
              );
            }}
          />
          {unreachableBands(points).map((band) => (
            <ReferenceArea key={band.from} x1={time(band.from)} x2={time(band.to)} fill="#dc2626" fillOpacity={0.15} ifOverflow="extendDomain" />
          ))}
          <Line type="monotone" dataKey="latency_ms" stroke="#2563eb" dot={false} strokeWidth={2} connectNulls={false} isAnimationActive={false} />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}
