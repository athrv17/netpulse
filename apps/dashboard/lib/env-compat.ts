/**
 * One-release compatibility shim for the TELEMETRY_* -> NETPULSE_* env rename (server runtime only).
 * Mirrors apps/api/src/lib/env-compat.ts. An explicitly set NETPULSE_* value always wins.
 */
const LEGACY_PREFIXES: ReadonlyArray<readonly [legacy: string, current: string]> = [
  ["NEXT_PUBLIC_TELEMETRY_", "NEXT_PUBLIC_NETPULSE_"],
  ["TELEMETRY_", "NETPULSE_"],
];

let warned = false;

export function applyEnvCompat(env: NodeJS.ProcessEnv = process.env): string[] {
  const copied: string[] = [];
  for (const key of Object.keys(env)) {
    const match = LEGACY_PREFIXES.find(([legacy]) => key.startsWith(legacy));
    if (!match) continue;
    const [legacy, current] = match;
    const target = current + key.slice(legacy.length);
    const value = env[key];
    if (value === undefined) continue;
    if (env[target] !== undefined && env[target] !== "") continue;
    env[target] = value;
    copied.push(key);
  }
  if (copied.length > 0 && !warned) {
    warned = true;
    console.warn(
      `[env-compat] Legacy env var(s) mapped to NETPULSE_* names: ${copied.join(", ")}. Rename them; this shim will be removed.`
    );
  }
  return copied;
}
