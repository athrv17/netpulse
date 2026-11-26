import type { Metadata } from "next";
import { CookiesPageContent } from "@/app/components/marketing/cookies/CookiesPageContent";

export const metadata: Metadata = {
  title: "Cookie Policy",
  description:
    "How NetPulse uses cookies and similar storage technologies, and how to control them.",
  alternates: { canonical: "./" },
  openGraph: {
    title: "Cookie Policy — NetPulse",
    description: "A plain-English summary of the cookies and storage NetPulse uses.",
  },
};

export default function CookiesPage() {
  return <CookiesPageContent />;
}
