import { describe, expect, it } from "vitest";
import robots from "@/app/robots";
import { PUBLIC_SEO_PATHS, sitemapPaths, sitemapPriority } from "./public-seo-paths";

describe("public SEO paths", () => {
  it("includes public docs and legal pages and excludes dashboard/auth routes", () => {
    expect(PUBLIC_SEO_PATHS).toContain("");
    expect(PUBLIC_SEO_PATHS).toContain("/docs");
    expect(PUBLIC_SEO_PATHS).toContain("/docs/self-hosting");
    expect(PUBLIC_SEO_PATHS).toContain("/docs/alerts");
    expect(PUBLIC_SEO_PATHS).toContain("/privacy");
    expect(PUBLIC_SEO_PATHS).not.toContain("/dashboard");
    expect(PUBLIC_SEO_PATHS).not.toContain("/login");
    expect(PUBLIC_SEO_PATHS).not.toContain("/register");
    expect(PUBLIC_SEO_PATHS).not.toContain("/pricing");
  });

  it("ranks home and docs above generic public pages", () => {
    expect(sitemapPriority("")).toBe(1);
    expect(sitemapPriority("/docs")).toBe(0.9);
    expect(sitemapPriority("/privacy")).toBe(0.75);
  });

  it("sitemap lists exactly the public paths", () => {
    expect(sitemapPaths()).toEqual(PUBLIC_SEO_PATHS);
  });

  it("robots.txt does not block any public path", () => {
    const rules = robots().rules;
    const list = Array.isArray(rules) ? rules : [rules];
    for (const rule of list) {
      const disallow = ([] as string[]).concat(rule.disallow ?? []);
      for (const path of PUBLIC_SEO_PATHS) {
        if (path === "") continue;
        expect(disallow.some((d) => path.startsWith(d))).toBe(false);
      }
    }
  });
});
