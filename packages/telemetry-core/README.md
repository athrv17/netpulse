# @netpulse/core

Framework-agnostic browser/Node SDK for [NetPulse](https://github.com/athrv17/netpulse): events, errors, sessions and Web Vitals.

```ts
import { init, trackEvent, trackError } from "@netpulse/core";

init({
  ingestUrl: "http://localhost:3001",
  app: "my-app",
  apiKey: "tt_live_<publicId>_<secret>",
});

trackEvent("button_click", { id: "submit" });
trackError(new Error("Something broke"), { page: "/checkout" });
```

Full guide: [docs/sdk-core.md](https://github.com/athrv17/netpulse/blob/main/docs/sdk-core.md)

License: MIT (see the repository LICENSE).
