import Link from "next/link";

/** Small count pill shown next to a device name when the 24-hour scan flagged it. */
export function AnomalyBadge({ count, deviceId }: { count: number; deviceId: string }) {
  if (count <= 0) return null;
  return (
    <Link
      href={`/dashboard/anomalies`}
      className="ml-2 inline-block rounded-full bg-amber-100 px-2 py-0.5 align-middle text-xs font-medium text-amber-800 hover:bg-amber-200 dark:bg-amber-950/40 dark:text-amber-300"
      title={`${count} anomal${count === 1 ? "y" : "ies"} in the last 24 hours`}
      data-testid="anomaly-badge"
      data-device-id={deviceId}
    >
      {count} anomal{count === 1 ? "y" : "ies"}
    </Link>
  );
}
