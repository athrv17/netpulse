import { HOSTED_API_URL } from "@/lib/hosted-cloud";

/**
 * Install and setup snippets for the two SDKs NetPulse ships: the framework-agnostic core
 * (browser / React) and the Node.js wrapper used by remote agents.
 */

/** Prefill .env for the API keys dashboard (secret only when freshly created). */
export function buildNextEnvLocal(apiKey: string, app = "my-agent"): string {
  return `# .env — paste into your agent or app
NETPULSE_INGEST_URL=${HOSTED_API_URL}
NETPULSE_API_KEY=${apiKey}
NETPULSE_APP=${app}`;
}

export const reactInstall = `pnpm add @netpulse/core
# or
npm install @netpulse/core`;

export const reactSetup = `import { init, trackEvent, trackError, screen, identify } from "@netpulse/core";

init({
  ingestUrl: "${HOSTED_API_URL}",
  app: "my-app",
  apiKey: "tt_live_<publicId>_<secret>",
});

trackEvent("button_click", { id: "submit" });
trackError(new Error("Something broke"), { page: "/checkout" });
screen("/home");
identify("user-123");`;

export const reactTestError = `import { trackError } from "@netpulse/core";

trackError(new Error("Test error from React"), { page: "/" });`;

export const nodeInstall = `pnpm add @netpulse/node
# or
npm install @netpulse/node`;

export const nodeSetup = `import { init, trackEvent, trackError } from "@netpulse/node";

init({
  ingestUrl: process.env.NETPULSE_INGEST_URL || "${HOSTED_API_URL}",
  app: "edge-agent",
  apiKey: process.env.NETPULSE_API_KEY,
  platform: "node",
});

trackEvent("agent_started", { version: "1.0.0" });
trackError(new Error("SNMP timeout"), { host: "10.0.0.1" });`;

export const nodeMiddleware = `import { middleware } from "@netpulse/node";

const telemetryMiddleware = middleware({ trackRequestBody: false });

// Express-style
app.use((req, res, next) => {
  telemetryMiddleware(req, res, () => {
    next();
  });
});`;

export const nodeExpressErrorHandler = `import express from "express";
import { init, middleware, trackError } from "@netpulse/node";

init({
  ingestUrl: process.env.NETPULSE_INGEST_URL || "${HOSTED_API_URL}",
  app: "my-api",
  apiKey: process.env.NETPULSE_API_KEY,
});

const app = express();
app.use(middleware());

// Error-handling middleware: four arguments, registered after all routes.
app.use((err, req, res, next) => {
  trackError(err, { method: req.method, url: req.originalUrl });
  next(err);
});`;

export const nodeCommonJs = `// CommonJS file (.cjs, or "type" is not "module"): load the ESM package with import()
async function main() {
  const { init, trackEvent, flush } = await import("@netpulse/node");
  init({ ingestUrl: process.env.NETPULSE_INGEST_URL || "${HOSTED_API_URL}", app: "my-script", apiKey: process.env.NETPULSE_API_KEY });
  trackEvent("script_finished");
  await flush();
}

main();`;

export const nodeTestError = `import { trackError } from "@netpulse/node";

trackError(new Error("Test error from Node.js"), { route: "/health" });`;
