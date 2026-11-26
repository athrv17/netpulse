import type { Metadata } from "next";
import Link from "next/link";
import { Nav } from "@/app/components/marketing/nav";
import { Footer } from "@/app/components/marketing/footer";
import { MarketingNavLink } from "@/app/components/marketing/MarketingNavLink";
import { socialPreviewImage } from "@/lib/social-image";
import { metadataBaseOrFallback } from "@/lib/site-url";
import { getDashboardSessionId } from "@/lib/dashboard-project";

const homeTitle = "NetPulse — self-hosted network device monitoring";
const homeDescription =
  "Poll switches, access points, and servers over SNMP, alert on reachability and latency, and watch it all on a live dashboard. Open source and self-hostable.";

const DASHBOARD_HREF = "/dashboard/overview";

const features = [
  {
    title: "SNMP device polling",
    desc: "Reachability, uptime, interface state, latency, and packet loss collected every 30 seconds from every device you register.",
  },
  {
    title: "Alert rules with webhooks",
    desc: "Fire when a device drops or latency climbs. Deliveries go through a durable webhook queue with retries and cooldowns.",
  },
  {
    title: "Live dashboard",
    desc: "One view of every device, with per-device history and live status updates, scoped by organization and project.",
  },
];

export function generateMetadata(): Metadata {
  const origin = metadataBaseOrFallback().origin;

  return {
    title: { absolute: homeTitle },
    description: homeDescription,
    alternates: { canonical: `${origin}/` },
    openGraph: {
      title: homeTitle,
      description: homeDescription,
      url: `${origin}/`,
      images: [socialPreviewImage],
    },
    twitter: {
      title: homeTitle,
      description: homeDescription,
      images: [socialPreviewImage.url],
    },
  };
}

export default async function LandingPage() {
  const isAuthenticated = Boolean(await getDashboardSessionId());
  const primaryHref = isAuthenticated ? DASHBOARD_HREF : "/register";
  const primaryLabel = isAuthenticated ? "Open dashboard" : "Create an account";

  return (
    <main id="main-content" className="marketing-main-offset min-h-screen bg-background text-foreground">
      <Nav isAuthenticated={isAuthenticated} />

      <section className="relative overflow-hidden pt-40 pb-20 sm:pt-48 sm:pb-28">
        <div aria-hidden className="glow-blue pointer-events-none absolute inset-0 -z-10 opacity-90" />
        <div
          aria-hidden
          className="grid-bg pointer-events-none absolute inset-0 -z-20 opacity-[0.35] [mask-image:radial-gradient(ellipse_60%_50%_at_50%_30%,#000_30%,transparent_75%)]"
        />
        <div className="mx-auto max-w-5xl px-6 text-center">
          <p className="inline-flex items-center gap-2 rounded-full border border-border bg-surface/60 px-3 py-1 text-xs text-muted-foreground backdrop-blur">
            <span aria-hidden className="relative flex h-1.5 w-1.5">
              <span className="absolute inset-0 animate-pulse-dot rounded-full bg-success" />
              <span className="relative h-1.5 w-1.5 rounded-full bg-success" />
            </span>
            Open source · MIT · Self-hosted
          </p>
          <h1 className="mt-7 text-balance text-3xl font-semibold leading-[1.08] tracking-tight sm:text-5xl md:text-6xl lg:text-7xl">
            NetPulse
            <br />
            <span className="text-muted-foreground">self-hosted network device monitoring.</span>
          </h1>
          <p className="mx-auto mt-6 max-w-xl text-balance text-base text-muted-foreground sm:text-lg">
            {homeDescription}
          </p>
          <div className="mt-9 flex flex-wrap items-center justify-center gap-2">
            <MarketingNavLink
              href={primaryHref}
              pendingLabel={isAuthenticated ? "Opening dashboard…" : "Loading…"}
              className="inline-flex items-center gap-1.5 rounded-full bg-primary px-5 py-2.5 text-sm font-medium text-primary-foreground transition-transform hover:scale-[1.02]"
            >
              {primaryLabel}
            </MarketingNavLink>
            {!isAuthenticated ? (
              <MarketingNavLink
                href="/login"
                pendingLabel="Loading…"
                className="inline-flex items-center gap-2 rounded-full border border-border bg-surface px-5 py-2.5 text-sm text-foreground transition-colors hover:bg-surface-elevated"
              >
                Sign in
              </MarketingNavLink>
            ) : null}
            <Link
              href="/docs"
              className="inline-flex items-center gap-2 rounded-full border border-border bg-surface px-5 py-2.5 text-sm text-foreground transition-colors hover:bg-surface-elevated"
            >
              Read the docs
            </Link>
          </div>
        </div>
      </section>

      <section id="features" className="relative scroll-mt-28 pb-28">
        <div className="mx-auto max-w-6xl px-6">
          <ul className="grid gap-px overflow-hidden rounded-2xl border border-border bg-border md:grid-cols-3">
            {features.map((f) => (
              <li key={f.title} className="bg-background p-6">
                <h2 className="text-[15px] font-medium tracking-tight">{f.title}</h2>
                <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{f.desc}</p>
              </li>
            ))}
          </ul>
        </div>
      </section>

      <Footer />
    </main>
  );
}
