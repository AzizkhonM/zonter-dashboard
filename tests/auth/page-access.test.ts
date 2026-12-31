import { readdirSync } from "node:fs";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import DashboardShell from "@/app/[locale]/(dashboard)/DashboardShell";
import DashboardLayout from "@/app/[locale]/(dashboard)/layout";
import { signToken, type JwtPayload } from "@/lib/jwt";
import { prisma } from "@/lib/prisma";
import { cookieJar } from "../support/doubles";
import { createUser, signTestToken } from "../support/helpers";

// Translations only work inside a running Next.js server.
vi.mock("next-intl/server", () => ({
  getTranslations: vi.fn(async () => (key: string) => key),
}));
const { getTranslations } = await import("next-intl/server");

type Page = (props: {
  params: Promise<{ locale: string; slug: string }>;
}) => Promise<ReactNode>;

// Every page in these folders is tested, so a new one without a check fails.
const pagesIn = (group: string) =>
  readdirSync(`app/[locale]/${group}`, { recursive: true, encoding: "utf8" })
    .map((file) => `app/[locale]/${group}/${file.replaceAll("\\", "/")}`)
    .filter((file) => file.endsWith("/page.tsx"));
const adminPages = pagesIn("(admin)");
const dashboardPages = pagesIn("(dashboard)");
const allPages = [...adminPages, ...dashboardPages];

const user = { userId: "user-1", role: "USER" } as const;
const admin = { userId: "admin-1", role: "SUPER_ADMIN" } as const;

const badTokens = {
  missing: async () => undefined,
  expired: () => signTestToken(admin, { expiresAt: Date.now() - 60_000 }),
  forged: () => signTestToken(admin, { secret: "another-secret" }),
  malformed: async () => "not-a-token",
  "without a role": () => signTestToken({ userId: "admin-1" } as JwtPayload),
};
const badKinds = Object.keys(badTokens) as (keyof typeof badTokens)[];

const queries = [
  vi.spyOn(prisma.organizationMember, "findMany"),
  vi.spyOn(prisma.organization, "findUnique"),
];

/** Runs a page like Next.js does. Returns the redirect target or the page. */
async function open(file: string, token?: string, locale = "en") {
  if (token) cookieJar.set("token", token);
  const { default: page } = (await import(/* @vite-ignore */ `../../${file}`)) as { default: Page };
  try {
    const params = Promise.resolve({ locale, slug: "getting-started" });
    return { page: await page({ params }), redirect: null };
  } catch (error) {
    const digest = String((error as { digest?: string }).digest);
    if (!digest.startsWith("NEXT_REDIRECT;")) throw error;
    return { page: null, redirect: digest.split(";")[2] };
  }
}

function expectNothingWasRead() {
  for (const query of queries) expect(query).not.toHaveBeenCalled();
  expect(getTranslations).not.toHaveBeenCalled();
}

beforeEach(async () => {
  await createUser({ id: admin.userId, role: admin.role });
  await createUser({ id: user.userId, email: "user@zonter.test" });
  for (const query of queries) query.mockClear();
  vi.mocked(getTranslations).mockClear();
});

it("finds all protected pages", () => {
  expect(adminPages.length).toBeGreaterThanOrEqual(4);
  expect(dashboardPages.length).toBeGreaterThanOrEqual(6);
});

describe.each(badKinds)("with a token that is %s", (kind) => {
  it.each(allPages)("%s goes to login before reading anything", async (file) => {
    expect(await open(file, await badTokens[kind]())).toEqual({
      page: null,
      redirect: "/en/login",
    });
    expectNothingWasRead();
  });
});

describe("with a valid token", () => {
  it.each(adminPages)("%s refuses an ordinary user", async (file) => {
    expect((await open(file, await signToken(user))).redirect).toBe("/en/login");
    expectNothingWasRead();
  });

  it.each(adminPages)("%s opens for an administrator", async (file) => {
    const { page, redirect } = await open(file, await signToken(admin));
    expect(redirect).toBeNull();
    expect(page).toBeTruthy();
  });

  it.each(dashboardPages)("%s refuses an administrator", async (file) => {
    expect((await open(file, await signToken(admin))).redirect).toBe("/en/login");
    expectNothingWasRead();
  });

  it.each(dashboardPages)("%s opens for an ordinary user", async (file) => {
    const { page, redirect } = await open(file, await signToken(user));
    expect(redirect).toBeNull();
    expect(page).toBeTruthy();
  });

  it("the dashboard reads only the signed-in person's organizations", async () => {
    const files = dashboardPages.filter((file) =>
      /\/dashboard\/(organizations\/)?page\.tsx$/.test(file)
    );
    expect(files).toHaveLength(2);
    for (const file of files) await open(file, await signToken(user));
    expect(queries[0]).toHaveBeenCalledTimes(2);
    for (const [query] of queries[0].mock.calls) {
      expect(query?.where).toEqual({ userId: user.userId });
    }
  });
});

describe("the language of the login page", () => {
  it.each([
    ["uz", "/uz/login"],
    ["en", "/en/login"],
    ["ru", "/ru/login"],
    // Next.js takes any first part of an address as the language.
    ["api", "/uz/login"],
    ["a.b", "/uz/login"],
    ["EN", "/uz/login"],
    ["%2F%2Fevil.test", "/uz/login"],
    ["//evil.test", "/uz/login"],
  ])("%s → %s", async (locale, login) => {
    for (const file of [adminPages[0], dashboardPages[0]]) {
      expect((await open(file, undefined, locale)).redirect).toBe(login);
    }
  });
});

// The middleware skips "/api/...", so Next.js opens these pages with "api" as
// the language. The layout must redirect before the menu is drawn.
describe("the dashboard under /api", () => {
  const openLayout = (locale: string) =>
    DashboardLayout({ children: "page", params: Promise.resolve({ locale }) });

  // Everyone but a user. The middleware sends an administrator from the login
  // page to the admin area.
  const refused = { ...badTokens, "an administrator's": () => signToken(admin) };
  const refusedKinds = Object.keys(refused) as (keyof typeof refused)[];

  describe.each(refusedKinds)("with a token that is %s", (kind) => {
    it.each([
      ["api", "/uz/login"],
      ["uz", "/uz/login"],
      ["en", "/en/login"],
      ["ru", "/ru/login"],
    ])("the layout redirects %s to %s without the menu", async (locale, login) => {
      const token = await refused[kind]();
      if (token) cookieJar.set("token", token);
      // Next.js answers with the status in this error if nothing was drawn yet.
      await expect(openLayout(locale)).rejects.toMatchObject({
        digest: `NEXT_REDIRECT;replace;${login};307;`,
      });
      expectNothingWasRead();
    });

    it.each(dashboardPages)("%s also redirects by itself", async (file) => {
      expect(await open(file, await refused[kind](), "api")).toEqual({
        page: null,
        redirect: "/uz/login",
      });
      expectNothingWasRead();
    });
  });

  it("opens for an ordinary user", async () => {
    cookieJar.set("token", await signToken(user));
    expect(await openLayout("api")).toMatchObject({
      type: DashboardShell,
      props: { children: "page" },
    });
    for (const file of dashboardPages) {
      const { page, redirect } = await open(file, undefined, "api");
      expect(redirect).toBeNull();
      expect(page).toBeTruthy();
    }
  });
});
