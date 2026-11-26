import Link from "next/link";
import { getBuildPlatformVersion } from "@/lib/platform-version";
import { CookieSettingsButton } from "./cookie-settings-button";
import { Logo } from "./logo";

type FooterColumn = { heading: string; links: { label: string; href: string }[] };

const cols: FooterColumn[] = [
  {
    heading: "Product",
    links: [
      { label: "Features", href: "/#features" },
      { label: "Create an account", href: "/register" },
      { label: "Sign in", href: "/login" },
    ],
  },
  {
    heading: "Resources",
    links: [
      { label: "Documentation", href: "/docs" },
      { label: "Alerts", href: "/docs/alerts" },
      { label: "Self-hosting", href: "/docs/self-hosting" },
      { label: "GitHub", href: "https://github.com/athrv17/netpulse" },
    ],
  },
  {
    heading: "Legal",
    links: [
      { label: "Contact", href: "/contact" },
      { label: "Privacy", href: "/privacy" },
      { label: "Terms", href: "/terms" },
      { label: "Cookies", href: "/cookies" },
    ],
  },
];

export function footerColumns(): FooterColumn[] {
  return cols;
}

export function Footer() {
  const columns = footerColumns();
  const version = getBuildPlatformVersion();
  return (
    <footer className="border-t border-border">
      <div className="mx-auto max-w-6xl px-6 py-16">
        <div className="grid gap-12 md:grid-cols-2 lg:grid-cols-[1.4fr_1fr_1fr_1fr]">
          <div>
            <Logo />
            <p className="mt-4 max-w-xs text-sm text-muted-foreground">
              Self-hosted network device monitoring. Open source under the MIT license.
            </p>
            <p className="mt-6 inline-flex items-center gap-2 rounded-full border border-border bg-surface px-3 py-1 text-xs text-muted-foreground">
              <span className="relative flex h-1.5 w-1.5">
                <span className="absolute inset-0 animate-pulse-dot rounded-full bg-success" />
                <span className="relative h-1.5 w-1.5 rounded-full bg-success" />
              </span>
              Self-hosted ready
            </p>
          </div>
          {columns.map((c) => (
            <div key={c.heading}>
              <p className="text-xs uppercase tracking-[0.16em] text-muted-foreground">{c.heading}</p>
              <ul className="mt-4 space-y-2.5">
                {c.links.map((l) => (
                  <li key={l.label}>
                    {l.href.startsWith("http") ? (
                      <a
                        href={l.href}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-sm text-foreground/85 hover:text-foreground"
                      >
                        {l.label}
                      </a>
                    ) : (
                      <Link href={l.href} className="text-sm text-foreground/85 hover:text-foreground">
                        {l.label}
                      </Link>
                    )}
                  </li>
                ))}
                {c.heading === "Legal" ? (
                  <li>
                    <CookieSettingsButton />
                  </li>
                ) : null}
              </ul>
            </div>
          ))}
        </div>

        <div className="mt-14 flex flex-col items-start justify-between gap-4 border-t border-border pt-8 text-xs text-muted-foreground sm:flex-row sm:items-center">
          <p>© {new Date().getFullYear()} NetPulse. Built on Telemetry Tracker (MIT).</p>
          <p className="font-mono">
            {version ? `v${version} · ` : ""}
            {new Date().toISOString().slice(0, 10)}
          </p>
        </div>
      </div>
    </footer>
  );
}
