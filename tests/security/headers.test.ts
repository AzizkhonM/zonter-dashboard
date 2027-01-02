import { unstable_getResponseFromNextConfig } from "next/experimental/testing/server";
import { describe, expect, it } from "vitest";
import nextConfig from "@/next.config";

// These tests check the configuration with Next.js's own matching. They do not
// start a server, so they cannot show what a route or Vercel adds or removes.

const GLOBAL = {
  "content-security-policy": "frame-ancestors 'none'; base-uri 'self'; object-src 'none'",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
};
const END_SESSION = "/api/auth/end-revoked-session";

const headersFor = async (path: string) => {
  const response = await unstable_getResponseFromNextConfig({
    url: `https://zonter.test${path}`,
    nextConfig,
  });
  response.headers.delete("content-type"); // Of the helper's empty answer.
  return Object.fromEntries(response.headers);
};

describe("security headers in next.config.ts", () => {
  it("does not name the framework", () => {
    expect(nextConfig.poweredByHeader).toBe(false);
  });

  it.each([
    "/",
    "/login",
    "/en",
    "/ru/register/verify",
    "/en/admin/organizations/club",
    "/api/auth/me",
    "/api/auth/callback/google?code=1",
    "/_next/static/chunks/main.js",
    "/images/c4_hologram.png",
    "/not/a/page",
  ])("sets exactly the global headers for %s", async (path) => {
    // Nothing else either, such as HSTS, which Vercel adds.
    expect(await headersFor(path)).toEqual(GLOBAL);
  });

  it("has the rule for ending a session after the global one", async () => {
    const sources = (await nextConfig.headers!()).map((rule) => rule.source);
    expect(sources).toEqual(["/:path*", END_SESSION]);
  });

  it.each([END_SESSION, `${END_SESSION}?proof=secret&locale=en`])(
    "sends no address on from %s and keeps the other headers",
    async (path) => {
      expect(await headersFor(path)).toEqual({ ...GLOBAL, "referrer-policy": "no-referrer" });
    }
  );
});
