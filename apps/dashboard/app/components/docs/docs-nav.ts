export type DocsNavItem = {
  id: string;
  label: string;
  href: string;
};

export type DocsNavSection = {
  id: string;
  heading: string;
  items: DocsNavItem[];
};

export const docsNavSections: DocsNavSection[] = [
  {
    id: "start",
    heading: "Getting started",
    items: [
      { id: "introduction", label: "Introduction", href: "/docs#introduction" },
      { id: "quickstart", label: "Quickstart", href: "/docs#quickstart" },
      { id: "concepts", label: "Core concepts", href: "/docs#concepts" },
      { id: "projects", label: "Projects & API keys", href: "/docs#projects" },
    ],
  },
  {
    id: "platform",
    heading: "Platform",
    items: [
      { id: "dashboard", label: "Using the dashboard", href: "/docs/dashboard" },
      { id: "checkins", label: "Check-ins", href: "/docs/checkins" },
      { id: "alerts", label: "Alerts", href: "/docs/alerts" },
      { id: "mcp", label: "Agent access (MCP)", href: "/docs/mcp" },
    ],
  },
  {
    id: "reference",
    heading: "Reference",
    items: [
      { id: "ingest", label: "Ingest API", href: "/docs#ingest" },
      { id: "self-hosting", label: "Self-hosting", href: "/docs/self-hosting" },
    ],
  },
];

export const docsHomeAnchors = docsNavSections
  .flatMap((s) => s.items)
  .filter((i) => i.href.startsWith("/docs#"));
