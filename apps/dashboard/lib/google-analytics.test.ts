import { describe, expect, it, afterEach } from "vitest";
import {
  gaReferrerParams,
  isSensitiveQueryKey,
  sanitizeGaPageLocation,
  getGoogleAnalyticsMeasurementId,
  isMarketingAnalyticsPath,
} from "./google-analytics";

describe("getGoogleAnalyticsMeasurementId", () => {
  const env = process.env;

  afterEach(() => {
    process.env = { ...env };
  });

  it("returns explicit env override", () => {
    process.env.NEXT_PUBLIC_GA_MEASUREMENT_ID = "G-TEST123";
    expect(getGoogleAnalyticsMeasurementId()).toBe("G-TEST123");
  });

  it("returns null when no measurement id is configured (no built-in default)", () => {
    delete process.env.NEXT_PUBLIC_GA_MEASUREMENT_ID;
    process.env.NEXT_PUBLIC_SITE_URL = "http://localhost:3000";
    expect(getGoogleAnalyticsMeasurementId()).toBeNull();
  });

  it("ignores whitespace-only values", () => {
    process.env.NEXT_PUBLIC_GA_MEASUREMENT_ID = "   ";
    expect(getGoogleAnalyticsMeasurementId()).toBeNull();
  });
});

describe("isMarketingAnalyticsPath", () => {
  it("allows marketing and docs routes", () => {
    expect(isMarketingAnalyticsPath("/")).toBe(true);
    expect(isMarketingAnalyticsPath("/docs/alerts")).toBe(true);
    expect(isMarketingAnalyticsPath("/login")).toBe(true);
  });

  it("blocks dashboard product routes", () => {
    expect(isMarketingAnalyticsPath("/dashboard")).toBe(false);
    expect(isMarketingAnalyticsPath("/dashboard/overview")).toBe(false);
    expect(isMarketingAnalyticsPath("/dashboard/settings/billing")).toBe(false);
  });

  it("returns false when pathname is null or empty", () => {
    expect(isMarketingAnalyticsPath(null)).toBe(false);
    expect(isMarketingAnalyticsPath(undefined)).toBe(false);
    expect(isMarketingAnalyticsPath("")).toBe(false);
  });
});

describe("sanitizeGaPageLocation", () => {
  it("removes credential, reset, invite and email params and keeps the rest", () => {
    expect(
      sanitizeGaPageLocation(
        "http://localhost:3000/reset-password?token=t&code=c&reset=1&Email=x@y.z&invite=i&ref=hn&utm_source=x"
      )
    ).toBe("http://localhost:3000/reset-password?ref=hn&utm_source=x");
    expect(sanitizeGaPageLocation("http://localhost:3000/a?invite_token=1&reset-code=2&api_key=3&page=2")).toBe(
      "http://localhost:3000/a?page=2"
    );
  });
  it("drops key=value fragments but keeps anchors", () => {
    expect(sanitizeGaPageLocation("https://t.com/cb#access_token=x&state=y")).toBe("https://t.com/cb");
    expect(sanitizeGaPageLocation("https://t.com/docs#install")).toBe("https://t.com/docs#install");
  });
  it("does not strip harmless keys that merely contain a sensitive word", () => {
    expect(isSensitiveQueryKey("tokenizer")).toBe(false);
    expect(isSensitiveQueryKey("postcode")).toBe(false);
    expect(isSensitiveQueryKey("utm_source")).toBe(false);
    expect(isSensitiveQueryKey("magic_link")).toBe(true);
  });
});


describe("gaReferrerParams", () => {
  it("strips sensitive params from reset/invite referrers and is empty without a referrer", () => {
    expect(gaReferrerParams("http://localhost:3000/reset-password?token=t&email=a%40b.c&ref=hn")).toEqual({
      page_referrer: "http://localhost:3000/reset-password?ref=hn",
    });
    expect(gaReferrerParams("https://news.ycombinator.com/item?id=1")).toEqual({ page_referrer: "https://news.ycombinator.com/item?id=1" });
    expect(gaReferrerParams("")).toEqual({});
  });
});
