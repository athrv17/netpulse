import Link from "next/link";
import {
  DocsCodeBlock,
  DocsDefinitions,
  DocsInlineCode,
  DocsSection,
  DocsStep,
  DocsSteps,
} from "./DocsPrimitives";

export function DocsHomePage() {
  return (
    <article className="min-w-0 pb-24">
      <p className="text-xs uppercase tracking-[0.18em] text-muted-foreground">Documentation</p>
      <h1 className="mt-3 text-4xl font-semibold tracking-tight sm:text-5xl">
        Monitor your network from one place.
      </h1>
      <p className="mt-4 max-w-2xl text-base leading-relaxed text-muted-foreground">
        NetPulse is a self-hosted monitoring platform for switches, access points, and servers. Register
        devices, let the poller collect health metrics over SNMP, and alert on what changes. These pages
        cover the platform as it stands today; device polling, live updates, and the AI assistant arrive
        in later phases described in the repository roadmap.
      </p>

      <DocsSection id="introduction" title="Introduction" eyebrow="01">
        <p>
          NetPulse has three parts: a Fastify API that receives telemetry and evaluates alert rules, a set
          of background workers (poller, alert evaluator, webhook delivery, retention), and this Next.js
          dashboard. Everything is scoped to an organization and a project, with OWNER, EDITOR, and
          VIEWER roles.
        </p>
        <p>
          The platform is built on the open-source Telemetry Tracker core (MIT), which contributes the
          auth, multi-tenancy, alert rule, and webhook delivery layers.
        </p>
      </DocsSection>

      <DocsSection id="quickstart" title="Quickstart" eyebrow="02">
        <DocsSteps>
          <DocsStep n={1} title="Start the database">
            <DocsCodeBlock language="bash">docker compose up -d</DocsCodeBlock>
          </DocsStep>
          <DocsStep n={2} title="Configure and migrate">
            <DocsCodeBlock language="bash">{`cp apps/api/.env.example apps/api/.env
cp apps/dashboard/.env.example apps/dashboard/.env
pnpm install
pnpm db:migrate`}</DocsCodeBlock>
          </DocsStep>
          <DocsStep n={3} title="Run the API and dashboard">
            <DocsCodeBlock language="bash">{`pnpm dev:api        # http://localhost:3001
pnpm dev:dashboard  # http://localhost:3000`}</DocsCodeBlock>
            <p>
              Set <DocsInlineCode>NETPULSE_ALLOW_REGISTRATION=true</DocsInlineCode> on the API to create
              the first account, then make an organization and a project.
            </p>
          </DocsStep>
        </DocsSteps>
      </DocsSection>

      <DocsSection id="concepts" title="Core concepts" eyebrow="03">
        <DocsDefinitions
          items={[
            {
              term: "Organization & project",
              def: "Multi-tenant containers. Each project has its own API keys, devices, alert rules, and data isolation.",
            },
            {
              term: "Device",
              def: "A switch, access point, or server that NetPulse polls over SNMP on a fixed interval.",
            },
            {
              term: "Sample",
              def: "One poll result for a device: reachability, uptime, interface state, latency, and packet loss.",
            },
            {
              term: "Alert rule",
              def: "A condition evaluated on a schedule. When it fires, the event is queued for webhook delivery with retries and a cooldown.",
            },
          ]}
        />
      </DocsSection>

      <DocsSection id="projects" title="Projects & API keys" eyebrow="04">
        <p>
          Create an organization and project in the dashboard, then generate an API key under Settings.
          Keys use the <DocsInlineCode>tt_live_</DocsInlineCode> prefix and are shown once. Remote agents
          use the key to push samples for devices the central poller cannot reach.
        </p>
        <p>
          See{" "}
          <Link href="/docs/dashboard" className="text-brand hover:underline">
            Using the dashboard
          </Link>{" "}
          for org setup and key rotation, and{" "}
          <Link href="/docs/alerts" className="text-brand hover:underline">
            Alerts
          </Link>{" "}
          for rule conditions and webhook destinations.
        </p>
      </DocsSection>

      <DocsSection id="ingest" title="Ingest API" eyebrow="05">
        <p>
          Agents POST JSON to the API under <DocsInlineCode>/ingest/*</DocsInlineCode> with a project API
          key:
        </p>
        <DocsCodeBlock language="bash">{`curl -X POST http://localhost:3001/ingest/event \\
  -H "Authorization: Bearer tt_live_<publicId>_<secret>" \\
  -H "Content-Type: application/json" \\
  -d '{ "app": "edge-agent", "name": "agent.started", "properties": { "site": "hq" } }'`}</DocsCodeBlock>
        <p>
          Endpoints: <DocsInlineCode>POST /ingest/event</DocsInlineCode>,{" "}
          <DocsInlineCode>POST /ingest/error</DocsInlineCode>,{" "}
          <DocsInlineCode>POST /ingest/session</DocsInlineCode>, and{" "}
          <DocsInlineCode>POST /ingest/batch</DocsInlineCode>. Device sample ingest is added in the
          device monitoring phase.
        </p>
      </DocsSection>

      <DocsSection id="self-hosting" title="Self-hosting" eyebrow="06">
        <p>
          The monorepo includes the API (<DocsInlineCode>apps/api</DocsInlineCode>) and the dashboard (
          <DocsInlineCode>apps/dashboard</DocsInlineCode>). Run both locally or build the Docker images
          under <DocsInlineCode>selfhost/</DocsInlineCode>. See{" "}
          <Link href="/docs/self-hosting" className="text-brand hover:underline">
            Self-hosting
          </Link>{" "}
          and the repository README for environment variables and database setup.
        </p>
      </DocsSection>
    </article>
  );
}
