import type { Metadata } from "next";
import { DocsHomePage } from "@/app/components/docs/DocsHomePage";

export const metadata: Metadata = {
  title: "Documentation",
  description:
    "Register devices, configure alert rules, and run NetPulse on your own infrastructure.",
  alternates: { canonical: "./" },
  openGraph: {
    title: "Documentation — NetPulse",
    description:
      "Guides for the NetPulse network monitoring platform.",
  },
};

export default function DocsPage() {
  return <DocsHomePage />;
}
