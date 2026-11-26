/**
 * One-release compatibility shim for the TELEMETRY_* -> NETPULSE_* env rename.
 *
 * For every `TELEMETRY_X` (or `NEXT_PUBLIC_TELEMETRY_X`) that is set while its `NETPULSE_X`
 * counterpart is not, copy the value across and warn once. An explicitly set NETPULSE_* value
 * always wins. Import this module before anything that reads configuration.
 */

const LEGACY_PREFIXES: ReadonlyArray<readonly [legacy: string, current: string]> = [
  ["NEXT_PUBLIC_TELEMETRY_", "NEXT_PUBLIC_NETPULSE_"],
  ["TELEMETRY_", "NETPULSE_"],
];

export type EnvCompatResult = { copied: string[]; skipped: string[] };

export function applyEnvCompat(
  env: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = (m) => console.warn(m)
): EnvCompatResult {
  const copied: string[] = [];
  const skipped: string[] = [];

  for (const key of Object.keys(env)) {
    const match = LEGACY_PREFIXES.find(([legacy]) => key.startsWith(legacy));
    if (!match) continue;
    const [legacy, current] = match;
    const target = current + key.slice(legacy.length);
    const value = env[key];
    if (value === undefined) continue;
    if (env[target] !== undefined && env[target] !== "") {
      skipped.push(key);
      continue;
    }
    env[target] = value;
    copied.push(key);
  }

  if (copied.length > 0) {
    warn(
      `[env-compat] Legacy env var(s) detected and mapped to their NETPULSE_* names: ${copied.join(", ")}. ` +
        "Rename them; this shim will be removed in a future release."
    );
  }

  return { copied, skipped };
}

applyEnvCompat();
