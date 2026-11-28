"use client";
import { DEVICE_TYPES, SNMP_AUTH_PROTOCOLS, SNMP_PRIV_PROTOCOLS, SNMP_V3_LEVELS, SNMP_VERSIONS, deviceTypeLabel, type DeviceFormDraft } from "@/lib/devices";

const inputClass = "rounded border border-border bg-background px-3 py-2";
const buttonClass = "rounded border border-border px-3 py-2 hover:bg-muted disabled:opacity-50";

type Props = {
  draft: DeviceFormDraft;
  mode: "create" | "edit";
  busy: boolean;
  onChange: (draft: DeviceFormDraft) => void;
  onSubmit: () => void;
  onCancel: () => void;
};

export function DeviceForm({ draft, mode, busy, onChange, onSubmit, onCancel }: Props) {
  const set = <K extends keyof DeviceFormDraft>(key: K, value: DeviceFormDraft[K]) => onChange({ ...draft, [key]: value });
  const secretHint = mode === "edit" ? " (leave blank to keep)" : "";
  return (
    <form
      className="grid gap-4 rounded border border-border p-4 sm:grid-cols-2"
      aria-label={mode === "create" ? "Add device" : "Edit device"}
      onSubmit={(event) => { event.preventDefault(); onSubmit(); }}
    >
      <label className="grid gap-1">Name<input className={inputClass} required maxLength={120} value={draft.name} onChange={(e) => set("name", e.target.value)} /></label>
      <label className="grid gap-1">Host (IP or DNS name)<input className={inputClass} required value={draft.host} onChange={(e) => set("host", e.target.value)} /></label>
      <label className="grid gap-1">Type<select className={inputClass} value={draft.type} onChange={(e) => set("type", e.target.value as DeviceFormDraft["type"])}>{DEVICE_TYPES.map((t) => <option key={t} value={t}>{deviceTypeLabel(t)}</option>)}</select></label>
      <label className="grid gap-1">SNMP version<select className={inputClass} value={draft.snmpVersion} onChange={(e) => set("snmpVersion", e.target.value as DeviceFormDraft["snmpVersion"])}>{SNMP_VERSIONS.map((v) => <option key={v} value={v}>{v === "V2C" ? "v2c" : v.toLowerCase()}</option>)}</select></label>
      <label className="grid gap-1">SNMP port<input className={inputClass} type="number" min={1} max={65535} required value={draft.snmpPort} onChange={(e) => set("snmpPort", e.target.value)} /></label>
      <label className="grid gap-1">Poll interval (seconds, 15–3600)<input className={inputClass} type="number" min={15} max={3600} required value={draft.pollIntervalSeconds} onChange={(e) => set("pollIntervalSeconds", e.target.value)} /></label>
      <label className="grid gap-1">Latency TCP port (optional; default 22, 80 for access points)<input className={inputClass} type="number" min={1} max={65535} value={draft.latencyTcpPort} onChange={(e) => set("latencyTcpPort", e.target.value)} /></label>
      <label className="flex items-end gap-2 pb-2"><input type="checkbox" checked={draft.enabled} onChange={(e) => set("enabled", e.target.checked)} />Enabled</label>
      {draft.snmpVersion !== "V3" ? (
        <label className="grid gap-1 sm:col-span-2">Community string{secretHint}<input className={inputClass} type="password" autoComplete="off" required={mode === "create"} value={draft.community} onChange={(e) => set("community", e.target.value)} /></label>
      ) : (
        <fieldset className="grid gap-4 sm:col-span-2 sm:grid-cols-2"><legend className="mb-2">SNMP v3 credentials{secretHint}</legend>
          <label className="grid gap-1">User<input className={inputClass} required={mode === "create"} value={draft.v3User} onChange={(e) => set("v3User", e.target.value)} /></label>
          <label className="grid gap-1">Security level<select className={inputClass} value={draft.v3Level} onChange={(e) => set("v3Level", e.target.value as DeviceFormDraft["v3Level"])}>{SNMP_V3_LEVELS.map((l) => <option key={l} value={l}>{l}</option>)}</select></label>
          {draft.v3Level !== "noAuthNoPriv" && <>
            <label className="grid gap-1">Auth protocol<select className={inputClass} value={draft.v3AuthProtocol} onChange={(e) => set("v3AuthProtocol", e.target.value as DeviceFormDraft["v3AuthProtocol"])}>{SNMP_AUTH_PROTOCOLS.map((p) => <option key={p} value={p}>{p}</option>)}</select></label>
            <label className="grid gap-1">Auth key<input className={inputClass} type="password" autoComplete="off" value={draft.v3AuthKey} onChange={(e) => set("v3AuthKey", e.target.value)} /></label>
          </>}
          {draft.v3Level === "authPriv" && <>
            <label className="grid gap-1">Priv protocol<select className={inputClass} value={draft.v3PrivProtocol} onChange={(e) => set("v3PrivProtocol", e.target.value as DeviceFormDraft["v3PrivProtocol"])}>{SNMP_PRIV_PROTOCOLS.map((p) => <option key={p} value={p}>{p}</option>)}</select></label>
            <label className="grid gap-1">Priv key<input className={inputClass} type="password" autoComplete="off" value={draft.v3PrivKey} onChange={(e) => set("v3PrivKey", e.target.value)} /></label>
          </>}
        </fieldset>
      )}
      <div className="flex items-end gap-2"><button className={buttonClass} disabled={busy}>Save</button><button type="button" className={buttonClass} onClick={onCancel}>Cancel</button></div>
    </form>
  );
}
