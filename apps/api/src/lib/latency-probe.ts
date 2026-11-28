import { connect } from "node:net";
import { execFile } from "node:child_process";

/**
 * Reachability + latency without raw sockets. Default is a TCP connect probe (works unprivileged
 * on Windows and in containers); `ping` mode shells out to the OS binary and parses its summary.
 */
export type LatencyProbeMode = "tcp" | "ping";

export type LatencyProbeOptions = {
  mode?: LatencyProbeMode;
  count?: number;
  timeoutMs?: number;
  /** Required for tcp mode. */
  tcpPort?: number;
  platform?: NodeJS.Platform;
};

export type LatencyProbeResult = {
  reachable: boolean;
  latencyMs: number | null;
  packetLossPct: number;
  error: string | null;
};

export function resolveLatencyProbeMode(env: NodeJS.ProcessEnv = process.env): LatencyProbeMode {
  return env.NETPULSE_LATENCY_PROBE === "ping" ? "ping" : "tcp";
}

export function tcpConnectOnce(host: string, port: number, timeoutMs: number): Promise<number | null> {
  return new Promise((resolve) => {
    const started = process.hrtime.bigint();
    const socket = connect({ host, port });
    let settled = false;
    const finish = (value: number | null) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs, () => finish(null));
    socket.once("connect", () => finish(Number(process.hrtime.bigint() - started) / 1e6));
    // A refused connection still proves the host is up; only timeouts / unreachable count as loss.
    socket.once("error", (err: NodeJS.ErrnoException) => finish(err.code === "ECONNREFUSED" ? Number(process.hrtime.bigint() - started) / 1e6 : null));
  });
}

export async function probeTcpLatency(host: string, port: number, count: number, timeoutMs: number): Promise<LatencyProbeResult> {
  const samples: number[] = [];
  for (let i = 0; i < count; i++) {
    const ms = await tcpConnectOnce(host, port, timeoutMs);
    if (ms !== null) samples.push(ms);
  }
  const lost = count - samples.length;
  return {
    reachable: samples.length > 0,
    latencyMs: samples.length ? Math.round((samples.reduce((a, b) => a + b, 0) / samples.length) * 100) / 100 : null,
    packetLossPct: Math.round((lost / count) * 1000) / 10,
    error: samples.length ? null : `tcp connect to ${host}:${port} timed out`,
  };
}

export function pingArgs(host: string, count: number, timeoutMs: number, platform: NodeJS.Platform): string[] {
  if (platform === "win32") return ["-n", String(count), "-w", String(timeoutMs), host];
  if (platform === "darwin") return ["-c", String(count), "-W", String(timeoutMs), host];
  return ["-c", String(count), "-W", String(Math.max(1, Math.ceil(timeoutMs / 1000))), host];
}

/** Parses Windows, Linux (iputils) and macOS ping summaries. */
export function parsePingOutput(output: string): { latencyMs: number | null; packetLossPct: number | null } {
  let packetLossPct: number | null = null;
  let latencyMs: number | null = null;
  const loss = output.match(/\((\d+(?:\.\d+)?)%\s*loss\)/i) ?? output.match(/(\d+(?:\.\d+)?)%\s*packet\s*loss/i);
  if (loss) packetLossPct = Number(loss[1]);
  const win = output.match(/Average\s*=\s*(\d+)\s*ms/i);
  if (win) latencyMs = Number(win[1]);
  const unix = output.match(/=\s*([\d.]+)\/([\d.]+)\/([\d.]+)(?:\/([\d.]+))?\s*ms/);
  if (unix) latencyMs = Number(unix[2]);
  return { latencyMs, packetLossPct };
}

export function runPing(host: string, count: number, timeoutMs: number, platform: NodeJS.Platform): Promise<string> {
  return new Promise((resolve) => {
    execFile("ping", pingArgs(host, count, timeoutMs, platform), { timeout: (timeoutMs + 500) * count + 2000, windowsHide: true }, (_err, stdout, stderr) => {
      // Non-zero exit means loss, not failure; the summary line still parses.
      resolve(`${stdout ?? ""}\n${stderr ?? ""}`);
    });
  });
}

export async function probePingLatency(host: string, count: number, timeoutMs: number, platform: NodeJS.Platform): Promise<LatencyProbeResult> {
  const output = await runPing(host, count, timeoutMs, platform);
  const parsed = parsePingOutput(output);
  if (parsed.packetLossPct === null) {
    return { reachable: false, latencyMs: null, packetLossPct: 100, error: "ping output could not be parsed" };
  }
  const reachable = parsed.packetLossPct < 100;
  return { reachable, latencyMs: reachable ? parsed.latencyMs : null, packetLossPct: parsed.packetLossPct, error: reachable ? null : `ping to ${host}: 100% loss` };
}

export async function probeLatency(host: string, options: LatencyProbeOptions = {}): Promise<LatencyProbeResult> {
  const count = options.count ?? 4;
  const timeoutMs = options.timeoutMs ?? 1000;
  const mode = options.mode ?? resolveLatencyProbeMode();
  if (mode === "ping") return probePingLatency(host, count, timeoutMs, options.platform ?? process.platform);
  if (!options.tcpPort) throw new Error("tcpPort is required for the tcp latency probe");
  return probeTcpLatency(host, options.tcpPort, count, timeoutMs);
}
