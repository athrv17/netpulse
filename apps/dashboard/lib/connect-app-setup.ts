import { HOSTED_API_URL } from "@/lib/hosted-cloud";
import { buildNextEnvLocal, nodeInstall, nodeSetup, reactInstall, reactSetup } from "@/lib/sdk-setup-snippets";

export const CONNECT_APP_FRAMEWORKS = [
  { id: "node", label: "Node.js agent", docsHref: "/docs#ingest" },
  { id: "react", label: "Browser / React", docsHref: "/docs#ingest" },
  { id: "other", label: "Other / direct HTTP", docsHref: "/docs#ingest" },
] as const;

export type ConnectAppFrameworkId = (typeof CONNECT_APP_FRAMEWORKS)[number]["id"];

export function frameworkLabel(id: string | null | undefined): string {
  return CONNECT_APP_FRAMEWORKS.find((f) => f.id === id)?.label ?? "SDK";
}

export function frameworkDocsHref(id: string | null | undefined): string {
  return CONNECT_APP_FRAMEWORKS.find((f) => f.id === id)?.docsHref ?? "/docs#ingest";
}

export type ConnectAppSnippets = {
  install: string;
  env: string;
  init: string;
  verify: string;
  /** Longer reference. Collapsed by default in the UI. */
  fullExample: string | null;
};

/** Short install + init snippets for the connect wizard (not a substitute for full docs). */
export function connectAppSnippets(
  framework: string | null | undefined,
  opts: { appName: string; apiKey?: string | null }
): ConnectAppSnippets {
  const app = opts.appName || "my-app";
  const key = opts.apiKey?.trim() || "tt_live_<publicId>_<secret>";
  const ingest = HOSTED_API_URL;
  const env = buildNextEnvLocal(key, app);

  if (framework === "node") {
    return {
      install: nodeInstall,
      env,
      init: `import { init } from "@netpulse/node";

init({
  ingestUrl: process.env.NETPULSE_INGEST_URL ?? "${ingest}",
  app: process.env.NETPULSE_APP ?? "${app}",
  apiKey: process.env.NETPULSE_API_KEY ?? "${key}",
});`,
      verify: `import { trackEvent } from "@netpulse/node";

trackEvent("app_connected");`,
      fullExample: nodeSetup,
    };
  }

  if (framework === "react") {
    return {
      install: reactInstall,
      env: `# .env
VITE_NETPULSE_INGEST_URL=${ingest}
VITE_NETPULSE_API_KEY=${key}
VITE_NETPULSE_APP=${app}`,
      init: `import { init } from "@netpulse/core";

init({
  ingestUrl: "${ingest}",
  app: "${app}",
  apiKey: "${key}",
});`,
      verify: `import { trackEvent } from "@netpulse/core";

trackEvent("app_connected");`,
      fullExample: reactSetup,
    };
  }

  return {
    install: `# No SDK required — POST JSON to the ingest API with your project key.`,
    env,
    init: `curl -X POST ${ingest}/ingest/event \\
  -H "Authorization: Bearer ${key}" \\
  -H "Content-Type: application/json" \\
  -d '{ "app": "${app}", "name": "app_connected" }'`,
    verify: `# A 2xx response means the project received the event.`,
    fullExample: null,
  };
}

export type ConnectWizardStep = "details" | "key" | "install" | "waiting";

/** Pick the best resume step for an already-registered app. */
export function resumeStepForApp(opts: {
  connected: boolean;
  hasActiveKey: boolean;
  viewOnly?: boolean;
}): ConnectWizardStep {
  if (opts.connected || opts.viewOnly) return "install";
  if (!opts.hasActiveKey) return "key";
  return "install";
}

export function connectAppHref(appName?: string | null, view?: boolean): string {
  const base = "/dashboard/apps/connect";
  const params = new URLSearchParams();
  if (appName?.trim()) params.set("app", appName.trim());
  if (view) params.set("view", "1");
  const q = params.toString();
  return q ? `${base}?${q}` : base;
}

export type OverviewSetupBannerMode =
  | "none"
  | "project_empty"
  | "finish_setup"
  | "quiet_window";

/**
 * Empty Overview: never-telemetry (finish setup) vs quiet time window vs brand-new project.
 * Prefer `firstEventAt` / `connected` from the ProjectApp registry.
 */
export function resolveOverviewSetupBanner(opts: {
  eventsCount: number;
  errorsCount: number;
  selectedApp?: string | null;
  projectApps: { name: string; connected: boolean; firstEventAt: string | null }[];
}): { mode: OverviewSetupBannerMode; appName: string | null } {
  if (opts.eventsCount > 0 || opts.errorsCount > 0) {
    return { mode: "none", appName: null };
  }

  const selected = opts.selectedApp?.trim() || null;
  if (selected) {
    const row = opts.projectApps.find((a) => a.name === selected);
    if (row?.connected || row?.firstEventAt) {
      return { mode: "quiet_window", appName: selected };
    }
    return { mode: "finish_setup", appName: selected };
  }

  const unfinished = opts.projectApps.find((a) => !a.connected && !a.firstEventAt);
  if (unfinished) {
    return { mode: "finish_setup", appName: unfinished.name };
  }
  if (opts.projectApps.some((a) => a.connected || a.firstEventAt)) {
    return { mode: "quiet_window", appName: null };
  }
  return { mode: "project_empty", appName: null };
}
