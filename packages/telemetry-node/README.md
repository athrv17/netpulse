# @netpulse/node

Node.js SDK for [NetPulse](https://github.com/athrv17/netpulse): uncaught exceptions, request middleware and cron check-ins. Intended for remote agents that push telemetry to a NetPulse API.

```ts
import { init, trackEvent, trackError } from "@netpulse/node";

init({
  ingestUrl: process.env.NETPULSE_INGEST_URL ?? "http://localhost:3001",
  app: "edge-agent",
  apiKey: process.env.NETPULSE_API_KEY,
  platform: "node",
});

trackEvent("agent_started");
```

Full guide: [docs/sdk-node.md](https://github.com/athrv17/netpulse/blob/main/docs/sdk-node.md)

License: MIT (see the repository LICENSE).
