import snmp, { type Session, type Varbind } from "net-snmp";
import type { SnmpVersion } from "@prisma/client";
import type { DeviceSecret } from "./devices.js";

export const OID_SYS_UPTIME = "1.3.6.1.2.1.1.3.0";
export const OID_IF_OPER_STATUS = "1.3.6.1.2.1.2.2.1.8";
/** Cap the ifOperStatus walk so a core switch with thousands of ports cannot stall a poll. */
export const MAX_INTERFACES = 512;

export const IF_OPER_STATUS_LABELS: Record<number, string> = {
  1: "up",
  2: "down",
  3: "testing",
  4: "unknown",
  5: "dormant",
  6: "notPresent",
  7: "lowerLayerDown",
};

export type SnmpTarget = {
  host: string;
  port: number;
  version: SnmpVersion;
  secret: DeviceSecret;
};

export type SnmpProbeResult = {
  uptimeSeconds: number | null;
  ifOperStatus: Record<string, string> | null;
  error: string | null;
};

/** Pure mapper from varbinds to the sample fields; unit-tested without a network. */
export function mapSnmpVarbinds(sysUpTime: Varbind | undefined, ifOperStatus: Varbind[]): Pick<SnmpProbeResult, "uptimeSeconds" | "ifOperStatus"> {
  let uptimeSeconds: number | null = null;
  if (sysUpTime && !snmp.isVarbindError(sysUpTime)) {
    const ticks = typeof sysUpTime.value === "bigint" ? Number(sysUpTime.value) : Number(sysUpTime.value);
    if (Number.isFinite(ticks) && ticks >= 0) uptimeSeconds = Math.floor(ticks / 100);
  }
  const interfaces: Record<string, string> = {};
  for (const vb of ifOperStatus.slice(0, MAX_INTERFACES)) {
    if (snmp.isVarbindError(vb)) continue;
    const ifIndex = vb.oid.slice(OID_IF_OPER_STATUS.length + 1);
    if (!/^\d+$/.test(ifIndex)) continue;
    const code = Number(vb.value);
    interfaces[ifIndex] = IF_OPER_STATUS_LABELS[code] ?? `unknown(${code})`;
  }
  return { uptimeSeconds, ifOperStatus: Object.keys(interfaces).length > 0 ? interfaces : null };
}

const AUTH: Record<string, snmp.AuthProtocols> = {
  md5: snmp.AuthProtocols.md5,
  sha: snmp.AuthProtocols.sha,
  sha224: snmp.AuthProtocols.sha224,
  sha256: snmp.AuthProtocols.sha256,
  sha384: snmp.AuthProtocols.sha384,
  sha512: snmp.AuthProtocols.sha512,
};
const PRIV: Record<string, snmp.PrivProtocols> = {
  des: snmp.PrivProtocols.des,
  aes: snmp.PrivProtocols.aes,
  aes256b: snmp.PrivProtocols.aes256b,
  aes256r: snmp.PrivProtocols.aes256r,
};
const LEVEL: Record<string, snmp.SecurityLevel> = {
  noAuthNoPriv: snmp.SecurityLevel.noAuthNoPriv,
  authNoPriv: snmp.SecurityLevel.authNoPriv,
  authPriv: snmp.SecurityLevel.authPriv,
};

export function createSnmpSession(target: SnmpTarget, timeoutMs: number): Session {
  const common = { port: target.port, timeout: timeoutMs, retries: 1 };
  if (target.version === "V3") {
    if (target.secret.kind !== "v3") throw new Error("SNMP v3 device has no v3 credentials");
    const s = target.secret;
    return snmp.createV3Session(
      target.host,
      {
        name: s.user,
        level: LEVEL[s.level],
        ...(s.authProtocol ? { authProtocol: AUTH[s.authProtocol], authKey: s.authKey } : {}),
        ...(s.privProtocol ? { privProtocol: PRIV[s.privProtocol], privKey: s.privKey } : {}),
      },
      { ...common, version: 3 }
    );
  }
  if (target.secret.kind !== "community") throw new Error("SNMP v1/v2c device has no community string");
  return snmp.createSession(target.host, target.secret.community, { ...common, version: target.version === "V1" ? snmp.Version1 : snmp.Version2c });
}

function getVarbinds(session: Session, oids: string[]): Promise<Varbind[]> {
  return new Promise((resolve, reject) => {
    session.get(oids, (error, varbinds) => (error ? reject(error) : resolve(varbinds ?? [])));
  });
}

function walkSubtree(session: Session, oid: string): Promise<Varbind[]> {
  return new Promise((resolve, reject) => {
    const collected: Varbind[] = [];
    session.subtree(
      oid,
      20,
      (varbinds) => {
        for (const vb of varbinds) if (collected.length < MAX_INTERFACES) collected.push(vb);
      },
      (error) => (error ? reject(error) : resolve(collected))
    );
  });
}

function errorText(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}

/**
 * One SNMP poll: sysUpTime GET plus an ifOperStatus walk. A session is created per probe and
 * always closed. Any failure becomes `error` text; the caller decides reachability.
 */
export async function probeSnmp(
  target: SnmpTarget,
  options: { timeoutMs: number },
  createSession: (target: SnmpTarget, timeoutMs: number) => Session = createSnmpSession
): Promise<SnmpProbeResult> {
  let session: Session | null = null;
  try {
    session = createSession(target, options.timeoutMs);
    const [upVarbinds, ifVarbinds] = await Promise.all([
      getVarbinds(session, [OID_SYS_UPTIME]),
      walkSubtree(session, OID_IF_OPER_STATUS).catch(() => [] as Varbind[]),
    ]);
    const mapped = mapSnmpVarbinds(upVarbinds[0], ifVarbinds);
    const upError = upVarbinds[0] && snmp.isVarbindError(upVarbinds[0]) ? snmp.varbindError(upVarbinds[0]) : null;
    return { ...mapped, error: upError };
  } catch (error) {
    return { uptimeSeconds: null, ifOperStatus: null, error: errorText(error) };
  } finally {
    try {
      session?.close();
    } catch {
      /* socket already closed */
    }
  }
}
