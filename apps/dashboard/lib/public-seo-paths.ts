/**
 * Public, indexable marketing and docs paths for sitemap.xml.
 * Dashboard, auth, and other noindex routes must stay out of this list.
 */
export const PUBLIC_SEO_PATHS = [
  "",
  "/docs",
  "/docs/dashboard",
  "/docs/mcp",
  "/docs/self-hosting",
  "/docs/checkins",
  "/docs/alerts",
  "/contact",
  "/privacy",
  "/terms",
  "/cookies",
] as const;

export type PublicSeoPath = (typeof PUBLIC_SEO_PATHS)[number];

/** All sitemap paths for this build. */
export function sitemapPaths(_affiliatesEnabled = false): readonly PublicSeoPath[] {
  return PUBLIC_SEO_PATHS;
}

/** Content date for sitemap lastmod. Bump when public pages change. */
export const SITEMAP_LAST_MODIFIED = new Date("2026-11-26T00:00:00.000Z");

export function sitemapPriority(path: PublicSeoPath): number {
  if (path === "") return 1;
  if (path === "/docs") return 0.9;
  return 0.75;
}
