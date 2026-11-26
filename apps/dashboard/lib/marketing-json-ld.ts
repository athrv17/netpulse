import { resolveMetadataBase } from "@/lib/site-url";

const FALLBACK_ORIGIN = "http://localhost:3000";

export function marketingSiteOrigin(): string {
  return resolveMetadataBase()?.origin ?? FALLBACK_ORIGIN;
}

/** Organization + SoftwareApplication + WebSite graph for public marketing pages. */
export function marketingJsonLd(origin = marketingSiteOrigin()): Record<string, unknown> {
  const home = `${origin}/`;
  return {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "Organization",
        "@id": `${origin}/#organization`,
        name: "NetPulse",
        url: home,
        logo: `${origin}/icon.svg`,
      },
      {
        "@type": "SoftwareApplication",
        "@id": `${origin}/#app`,
        name: "NetPulse",
        applicationCategory: "DeveloperApplication",
        operatingSystem: "Web",
        url: home,
        description:
          "Self-hosted network device monitoring: SNMP polling, alert rules with webhooks, and a live dashboard. Open source (MIT).",
        publisher: { "@id": `${origin}/#organization` },
        offers: {
          "@type": "Offer",
          price: "0",
          priceCurrency: "EUR",
        },
      },
      {
        "@type": "WebSite",
        "@id": `${origin}/#website`,
        name: "NetPulse",
        url: home,
        publisher: { "@id": `${origin}/#organization` },
      },
    ],
  };
}
