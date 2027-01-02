import { readdirSync } from "node:fs";
import { getRewrittenUrl, unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { generateMetadata } from "@/app/[locale]/(admin)/admin/organizations/[slug]/layout";
import { signToken } from "@/lib/jwt";
import { prisma } from "@/lib/prisma";
import middleware, { config } from "@/middleware";
import { cookieJar } from "../support/doubles";
import { createUser, sessionCookie, signTestToken } from "../support/helpers";

// A running Next.js sets this global, and its matcher test helper needs it.
await vi.hoisted(async () => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  Object.assign(globalThis, { AsyncLocalStorage });
});

const user = { userId: "user-1", role: "USER" } as const;
const admin = { userId: "admin-1", role: "SUPER_ADMIN" } as const;
const expired = () => signTestToken(admin, { expiresAt: Date.now() - 60_000 });

/** Does Next.js run the middleware? Like its router, tries both spellings. */
function reachesMiddleware(path: string) {
  let decoded = path;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    // The router also keeps the original then.
  }
  return [path, decoded].some((url) =>
    unstable_doesMiddlewareMatch({ config, url: encodeControl(url), nextConfig: {} })
  );
}

/** A URL cannot hold tabs or line breaks, so keep them visible to the matcher. */
const encodeControl = (url: string) => url.replace(/[\t\n\r]/g, "_");

async function visit(path: string, token?: string) {
  const response = await middleware(
    new NextRequest(`http://localhost:3000${path}`, {
      headers: token ? { cookie: `token=${token}` } : {},
    })
  );
  const location = response.headers.get("location");
  return {
    response,
    redirect: location && new URL(location).pathname,
    clearsCookie: sessionCookie(response)?.value === "",
  };
}

/** Other spellings of the same page, with the language of the login page. */
const adminPaths: [string, string][] = [
  ["/admin", "uz"],
  ["/en/admin", "en"],
  ["/ru/admin/organizations", "ru"],
  // Encoded letters
  ["/%61dmin", "uz"],
  ["/en/%61dmin", "en"],
  ["/ru/%61dmin", "ru"],
  ["/uz/%61dmin", "uz"],
  ["/en/%61%64%6d%69%6e", "en"],
  ["/en/%61%64%6D%69%6E", "en"],
  ["/en/admi%6e/organizations/abc", "en"],
  // Encoded language
  ["/%65n/admin", "en"],
  ["/%65n/%61dmin", "en"],
  // Encoded more than once
  ["/en/%2561dmin", "en"],
  ["/en/%252561dmin", "en"],
  ["/en/%25252561dmin", "en"],
  // Encoded separators
  ["/en%2Fadmin", "en"],
  ["/en%252fadmin", "en"],
  ["/en/%2Fadmin", "en"],
  ["/en/%5Cadmin", "en"],
  ["/%2F%61dmin", "uz"],
  // Characters that next-intl removes
  ["/en/%09admin", "en"],
  ["/en/ad%0Amin", "en"],
  ["/en/%0Dadmin", "en"],
  ["/en/%2509admin", "en"],
  ["/en/%256%091dmin", "en"],
  // Repeated slashes and letter case
  ["/en//admin", "en"],
  ["/en///%61dmin", "en"],
  ["/EN/admin", "en"],
  ["/En/%61dmin", "en"],
  // Invalid encoding in another part
  ["/en/%61dmin/%FF", "en"],
  ["/en/%61dmin/%", "en"],
  ["/en/%61dmin/organizations/%E0%A4%A", "en"],
  // Dots, which used to skip the middleware
  ["/en/admin/organizations/x.y", "en"],
  ["/en/%61dmin/organizations/x.png", "en"],
  ["/en/admin/organizations/x%2Ey", "en"],
];

const dashboardPaths = adminPaths
  .filter(([path]) => /admin|%61dmin/.test(path) && !path.includes("organizations"))
  .map(([path, locale]): [string, string] => [
    path.replace("61dmin", "64ashboard").replace("admin", "dashboard"),
    locale,
  ])
  .concat([
    ["/en/dashboar%64", "en"],
    ["/en/dash%0Aboard", "en"],
    ["/en/dashboard/help/x.y", "en"],
  ]);

describe.each([
  ["admin", adminPaths, admin, user, "dashboard"],
  ["dashboard", dashboardPaths, user, admin, "admin"],
] as const)("%s pages under another spelling", (_area, paths, allowed, refused, otherArea) => {
  it.each(paths)("%s needs the right login", async (path, locale) => {
    const login = `/${locale}/login`;
    expect(reachesMiddleware(path)).toBe(true);
    expect((await visit(path)).redirect).toBe(login);
    expect((await visit(path, await signToken(refused))).redirect).toBe(
      `/${locale}/${otherArea}`
    );
    expect(await visit(path, await expired())).toMatchObject({
      redirect: login,
      clearsCookie: true,
    });
    const right = await visit(path, await signToken(allowed));
    expect(right.redirect ?? "").not.toContain("/login");
    expect(right.redirect ?? "").not.toContain(`/${otherArea}`);
  });
});

describe("made-up languages", () => {
  // These used to skip the middleware and open the page. Now next-intl adds the
  // real language, so no page has the resulting address.
  it.each([
    "/a.b/admin",
    "/a.b/admin/organizations/abc",
    "/apix/admin/organizations/abc",
    "/api-x/%61dmin",
    "/_nextx/admin",
    "/_next/admin",
    "/_next/admin/organizations/abc",
    "/images/admin/organizations/abc",
    "/fonts/admin/organizations/abc",
    "/xx/admin",
    "/a.b/dashboard",
  ])("%s no longer leads to a real page", async (path) => {
    expect(reachesMiddleware(path)).toBe(true);
    const { response } = await visit(path);
    const target = new URL(getRewrittenUrl(response)!).pathname;
    expect(target).toBe(`/uz${decodeURI(path)}`);
  });
});

describe("everything else keeps working", () => {
  it.each([
    "/organization/abc",
    "/organization/100%25",
    "/en/organization/%D0%BA%D0%BB%D1%83%D0%B1",
    "/en/organization/admin",
    "/organization/a%2Fadmin",
    "/en/organization/dashboard",
    "/en/organization/team.gg",
    `/organization/${"%25".repeat(2000)}`,
  ])("public page %s stays open", async (path) => {
    expect(reachesMiddleware(path)).toBe(true);
    for (const token of [undefined, await signToken(user), await expired()]) {
      expect((await visit(path, token)).redirect).toBeNull();
    }
  });

  const files = readdirSync("public", { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      `${entry.parentPath}/${entry.name}`.replaceAll("\\", "/").replace(/^public/, "")
    );

  it("finds the public files", () => {
    expect(files).toContain("/c4_bomb.glb");
    expect(files).toContain("/images/zmap-veto.png");
  });

  it.each([
    ...files,
    "/favicon.ico",
    "/robots.txt",
    "/api",
    "/api/auth/me",
    "/api/auth/callback/google",
    "/api/admin/organizations/x.y",
    "/_next/static/chunks/main.js",
    "/_next/image",
  ])("%s skips the middleware", (path) => {
    expect(reachesMiddleware(path)).toBe(false);
  });

  it("handles a very long hostile address quickly", async () => {
    const path = `/en/${"%25".repeat(5000)}61dmin`;
    const start = performance.now();
    await visit(path);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe("the organization's name in the page title", () => {
  const name = "Private Club";
  const title = (locale: string, slug: string) =>
    generateMetadata({ children: null, params: Promise.resolve({ locale, slug }) });

  beforeEach(async () => {
    await prisma.organization.deleteMany();
    await prisma.organization.create({
      data: { name, slug: "private-club", type: "COMMUNITY", country: "UZ" },
    });
  });

  it.each([
    ["no cookie", undefined],
    ["a user", () => signToken(user)],
    ["an expired administrator", expired],
    ["a forged administrator", () => signTestToken(admin, { secret: "another-secret" })],
    ["a malformed cookie", async () => "not-a-token"],
  ])("is hidden from %s", async (_who, makeToken) => {
    if (makeToken) cookieJar.set("token", await makeToken());
    for (const locale of ["uz", "en", "ru", "a.b"]) {
      expect(await title(locale, "private-club")).toEqual({
        title: "Organization | Zonter",
      });
    }
  });

  it("is shown to an administrator", async () => {
    await createUser({ id: admin.userId, role: admin.role });
    cookieJar.set("token", await signToken(admin));
    expect((await title("en", "private-club")).title).toBe(`Organization "${name}" | Zonter`);
    expect((await title("ru", "private-club")).title).toContain(name);
    expect((await title("uz", "private-club")).title).toContain(name);
    expect(await title("en", "missing")).toEqual({ title: "Organization | Zonter" });
  });
});
