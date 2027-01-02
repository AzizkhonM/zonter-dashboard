import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildCsp, createNonce } from "@/lib/csp";
import { signToken } from "@/lib/jwt";
import middleware, { config } from "@/middleware";
import { signTestToken } from "../support/helpers";

// These tests call the middleware directly. They show what it hands to Next.js,
// not that a running Next.js puts the nonce into its scripts.

// A running Next.js sets this global, and its matcher test helper needs it.
await vi.hoisted(async () => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  Object.assign(globalThis, { AsyncLocalStorage });
});

const HEADER = "content-security-policy-report-only";
/** How a middleware answer carries a request header for the page. */
const FORWARDED = `x-middleware-request-${HEADER}`;
const LOGOS = "https://logos.example.com";

const tokens = {
  nobody: async () => undefined,
  "a user": () => signToken({ userId: "user-1", role: "USER" }),
  "an admin": () => signToken({ userId: "admin-1", role: "SUPER_ADMIN" }),
  "an expired session": () =>
    signTestToken({ userId: "user-1", role: "USER" }, { expiresAt: Date.now() - 60_000 }),
};

/** What browsers send when they open a page. */
const ACCEPT = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";

const request = (path: string, headers: Record<string, string>) =>
  middleware(new NextRequest(`http://localhost:3000${path}`, { headers }));

/** Opens a page like a browser. */
const visit = (path: string, { token, ...headers }: Record<string, string | undefined> = {}) =>
  request(path, {
    accept: ACCEPT,
    "sec-fetch-dest": "document",
    ...headers,
    ...(token && { cookie: `token=${token}` }),
  });

const nonceOf = (policy: string | null) => /'nonce-([^']+)'/.exec(policy ?? "")?.[1];

beforeEach(() => {
  vi.stubEnv("VERCEL_ENV", "preview");
  vi.stubEnv("NEXT_PUBLIC_R2_PUBLIC_URL", `${LOGOS}/files`);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("policy", () => {
  it("is exactly the approved one", () => {
    expect(buildCsp("abc=").split("; ")).toEqual([
      "default-src 'self'",
      "script-src 'self' 'nonce-abc='",
      "style-src 'self' 'unsafe-inline'",
      `img-src 'self' blob: ${LOGOS}`,
      "connect-src 'self' blob:",
      "worker-src 'none'",
      "frame-src 'none'",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ]);
  });

  it.each([
    ["https://pub-1.r2.dev", "https://pub-1.r2.dev"],
    ["http://localhost:9000/bucket?a=1#b", "http://localhost:9000"],
    ["https://name:password@cdn.example.com/x", "https://cdn.example.com"],
  ])("allows only the origin of %s", (url, origin) => {
    vi.stubEnv("NEXT_PUBLIC_R2_PUBLIC_URL", url);
    expect(buildCsp("abc")).toContain(`img-src 'self' blob: ${origin};`);
  });

  it.each([
    undefined,
    "",
    "not a url",
    "cdn.example.com",
    "//cdn.example.com",
    "ftp://cdn.example.com",
    "data:image/png,x",
    "javascript:alert(1)",
    "https://*.r2.dev",
    "https://*",
    "https://a.com;script-src",
    "https://a.com,b.com",
  ])("leaves out the unusable logo address %s without failing", async (url) => {
    vi.stubEnv("NEXT_PUBLIC_R2_PUBLIC_URL", url);
    const response = await visit("/");
    expect(response.status).toBe(200);
    expect(response.headers.get(HEADER)).toContain("; img-src 'self' blob:; connect-src 'self' blob:;");
  });
});

describe("nonce", () => {
  it("is 16 secure random bytes in Base64", () => {
    const random = vi.spyOn(crypto, "getRandomValues");
    const weak = vi.spyOn(Math, "random");
    const nonce = createNonce();
    expect(random).toHaveBeenCalledOnce();
    expect(weak).not.toHaveBeenCalled();
    expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    expect(Buffer.from(nonce, "base64")).toEqual(Buffer.from(random.mock.results[0].value));
  });

  it("is new for every request", async () => {
    const nonces = await Promise.all(
      Array.from({ length: 50 }, async () => nonceOf((await visit("/en")).headers.get(HEADER)))
    );
    expect(nonces).not.toContain(undefined);
    expect(new Set(nonces).size).toBe(50);
  });
});

describe("where it is on", () => {
  it.each(["production", "development", undefined, "", "Preview", "preview ", "staging"])(
    "is off when VERCEL_ENV is %j",
    async (environment) => {
      vi.stubEnv("VERCEL_ENV", environment);
      for (const path of ["/", "/en/login"]) {
        const { headers } = await visit(path);
        expect(headers.has(HEADER)).toBe(false);
        expect(headers.has(FORWARDED)).toBe(false);
      }
    }
  );
});

describe("pages on Preview", () => {
  // One case for each place where the middleware hands over to next-intl.
  it.each([
    ["/", "nobody"],
    ["/en", "nobody"],
    ["/ru/login", "nobody"],
    ["/register", "nobody"],
    ["/en/no/such/page", "nobody"],
    ["/", "an expired session"],
    ["/en/login", "an expired session"],
    ["/en", "a user"],
    ["/dashboard", "a user"],
    ["/ru/admin", "an admin"],
  ] as const)("%s for %s gives Next.js and the browser the same policy", async (path, who) => {
    const { headers } = await visit(path, { token: await tokens[who]() });
    const policy = headers.get(HEADER);
    expect(nonceOf(policy)).toBeTruthy();
    expect(policy).toBe(buildCsp(nonceOf(policy)!));
    expect(headers.get(FORWARDED)).toBe(policy);
    // Without the name in this list, Next.js would drop the header.
    expect(headers.get("x-middleware-override-headers")!.split(",")).toContain(HEADER);
    expect(headers.has("content-security-policy")).toBe(false);
  });

  it("does not pass on policies that the visitor sends", async () => {
    const fake = "script-src 'nonce-fake'";
    const { headers } = await visit("/en", {
      "content-security-policy": fake,
      [HEADER]: fake,
      "x-other": "kept",
    });
    expect(headers.has("x-middleware-request-content-security-policy")).toBe(false);
    expect(headers.get("x-middleware-override-headers")!.split(",")).not.toContain("content-security-policy");
    expect(headers.get(FORWARDED)).toBe(headers.get(HEADER));
    expect(headers.get(HEADER)).not.toContain("fake");
    expect(headers.get("x-middleware-request-x-other")).toBe("kept");
  });
});

describe("HTML pages only", () => {
  const html: [string, Record<string, string>][] = [
    ["a document", { "sec-fetch-dest": "document", accept: ACCEPT }],
    ["a document with any Accept", { "sec-fetch-dest": "document", accept: "*/*" }],
    ["text/html without Fetch Metadata", { accept: ACCEPT }],
    ["text/html in capitals", { accept: "Text/HTML" }],
  ];
  const other: [string, Record<string, string>][] = [
    ["fetch", { "sec-fetch-dest": "empty", accept: "*/*" }],
    ["fetch that accepts text/html", { "sec-fetch-dest": "empty", accept: ACCEPT }],
    ["an image", { "sec-fetch-dest": "image", accept: "image/*" }],
    ["page data without Fetch Metadata", { accept: "text/x-component" }],
    ["page data that also accepts text/html", { accept: "text/x-component, text/html" }],
    ["page data marked as a document", { "sec-fetch-dest": "document", accept: "text/x-component" }],
    ["RSC: 1", { rsc: "1", accept: ACCEPT }],
    ["RSC: 1 marked as a document", { rsc: "1", "sec-fetch-dest": "document", accept: ACCEPT }],
    // What an older browser sends for page data, as the middleware sees it.
    ["any type without Fetch Metadata", { accept: "*/*" }],
    ["no hint at all", {}],
  ];
  const policies = ({ headers }: Response) => [headers.has(HEADER), headers.has(FORWARDED)];

  it.each(html)("%s gets the policy", async (_, headers) => {
    expect(policies(await request("/en", headers))).toEqual([true, true]);
  });

  it.each(other)("%s gets no policy", async (_, headers) => {
    expect(policies(await request("/en", headers))).toEqual([false, false]);
  });

  it.each(["production", "development"])("nothing gets it in %s", async (environment) => {
    vi.stubEnv("VERCEL_ENV", environment);
    for (const [name, headers] of [...html, ...other]) {
      expect(policies(await request("/en", headers)), name).toEqual([false, false]);
    }
  });
});

describe("everything else stays the same", () => {
  const paths = [
    "/",
    "/uz",
    "/uz/login",
    "/en",
    "/ru/register?session=expired",
    "/login",
    "/dashboard",
    "/en/dashboard/help",
    "/admin",
    "/ru/%61dmin",
    "/en//login",
    "/en/%FF",
    "/no/such/page",
  ];

  /** The whole answer without the policy itself. */
  async function answer(path: string, token: string | undefined) {
    const response = await visit(path, { token, "accept-language": "ru" });
    const headers = Object.fromEntries(response.headers);
    delete headers[HEADER];
    delete headers[FORWARDED];
    const names = headers["x-middleware-override-headers"]?.split(",");
    if (names) headers["x-middleware-override-headers"] = names.filter((name) => name !== HEADER).sort().join();
    return { status: response.status, headers, cookies: response.headers.getSetCookie() };
  }

  it.each(Object.keys(tokens) as (keyof typeof tokens)[])("for %s on every path", async (who) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const token = await tokens[who]();
    for (const path of paths) {
      vi.stubEnv("VERCEL_ENV", "production");
      const before = await answer(path, token);
      vi.stubEnv("VERCEL_ENV", "preview");
      expect(await answer(path, token), path).toEqual(before);
    }
  });

  it.each([
    ["/uz/login", "nobody"], // next-intl removes the default language
    ["/uz", "a user"],
    ["/dashboard", "nobody"],
    ["/en/admin", "a user"],
    ["/ru/dashboard", "an admin"],
    ["/en/login", "a user"],
    ["/en/dashboard", "an expired session"],
  ] as const)("the redirect from %s for %s has no policy", async (path, who) => {
    const { status, headers } = await visit(path, { token: await tokens[who]() });
    expect(status).toBe(307);
    expect(headers.has("location")).toBe(true);
    expect(headers.has(HEADER)).toBe(false);
  });

  it.each([
    "/api/auth/me",
    "/api/auth/end-revoked-session",
    "/_next/static/chunks/main.js",
    "/_next/image",
    "/c4_bomb.glb",
    "/studio_small_03_1k.hdr",
    "/images/c4_hologram.png",
    "/favicon.svg",
  ])("%s never reaches the middleware", (url) => {
    expect(unstable_doesMiddlewareMatch({ config, url, nextConfig: {} })).toBe(false);
  });
});
