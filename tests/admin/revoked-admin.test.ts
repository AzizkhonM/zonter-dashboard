import { readdirSync } from "node:fs";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateMetadata } from "@/app/[locale]/(admin)/admin/organizations/[slug]/layout";
import { GET as endRevokedSession } from "@/app/api/auth/end-revoked-session/route";
import { POST as login } from "@/app/api/auth/login/route";
import { endSessionPath } from "@/lib/account-access";
import { signToken } from "@/lib/jwt";
import { prisma } from "@/lib/prisma";
import middleware from "@/middleware";
import { cookieJar } from "../support/doubles";
import { createUser, PASSWORD, post, sessionCookie } from "../support/helpers";
import { captureLogs, expectNoneOf } from "../support/logs";

vi.mock("next-intl/server", () => ({
  getTranslations: async () => (key: string) => key,
}));

const email = "admin@zonter.test";
const slug = "private-club";
const origin = "http://localhost:3000";

// Found by reading the folders, so a new page or route is tested as well.
const filesIn = (folder: string, name: string) =>
  readdirSync(folder, { recursive: true, encoding: "utf8" })
    .map((file) => `${folder}/${file.replaceAll("\\", "/")}`)
    .filter((file) => file.endsWith(`/${name}`));
const pages = filesIn("app/[locale]/(admin)", "page.tsx");

type Handler = (
  req: Request,
  context: { params: Promise<{ id: string; slug: string }> }
) => Promise<Response>;
const handlers: [string, Handler][] = [];
for (const file of filesIn("app/api/admin", "route.ts")) {
  const route = (await import(/* @vite-ignore */ `../../${file}`)) as Record<string, Handler>;
  for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
    if (route[method]) handlers.push([`${method} ${file}`, route[method]]);
  }
}

let adminId: string;
let requestId: string;
let applicationId: string;

beforeEach(async () => {
  adminId = (await createUser({ email, role: "SUPER_ADMIN" })).id;
  const applicant = await createUser({ email: "applicant@zonter.test" });
  requestId = (
    await prisma.supportRequest.create({
      data: { userId: applicant.id, subject: "Private", message: "Private text" },
    })
  ).id;
  applicationId = (
    await prisma.organizationRequest.create({
      data: { userId: applicant.id, name: "Private Club", type: "COMMUNITY" },
    })
  ).id;
  await prisma.organization.deleteMany(); // Other files may leave some.
  await prisma.organization.create({
    data: { name: "Private Club", slug, type: "COMMUNITY" },
  });

  // A real login, made while the account was still an administrator.
  const response = await login(post({ email, password: PASSWORD }));
  cookieJar.set("token", sessionCookie(response)!.value);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await prisma.organization.deleteMany({ where: { slug } });
});

/** The body fits every route, so only the access check can stop it. */
function call(name: string, handler: Handler) {
  const method = name.split(" ")[0];
  const body = name.includes("organization-requests")
    ? { action: "reject", reviewNote: "No" }
    : name.includes("support-requests")
      ? { status: "CLOSED" }
      : { status: "SUSPENDED", expectedStatus: "ACTIVE", reason: "No" };
  const id = name.includes("support-requests") ? requestId : applicationId;
  return handler(
    new Request(`${origin}/api/admin`, {
      method,
      ...(method !== "GET" && { body: JSON.stringify(body) }),
    }),
    { params: Promise.resolve({ id, slug }) }
  );
}

async function open(file: string, locale = "en") {
  const { default: page } = await import(/* @vite-ignore */ `../../${file}`);
  try {
    await page({ params: Promise.resolve({ locale, slug }) });
    return null;
  } catch (error) {
    const digest = String((error as { digest?: string }).digest);
    if (!digest.startsWith("NEXT_REDIRECT;")) throw error;
    return digest.split(";")[2];
  }
}

const end = async (locale = "en") =>
  endRevokedSession(new Request(`${origin}${await endSessionPath(locale)}`));

const visitLogin = (token?: string) =>
  middleware(
    new NextRequest(`${origin}/en/login`, {
      headers: token ? { cookie: `token=${token}` } : {},
    })
  );

const revocations: [string, () => Promise<unknown>][] = [
  ["lost the role", () => prisma.user.update({ where: { id: adminId }, data: { role: "USER" } })],
  ["was deactivated", () => prisma.user.update({ where: { id: adminId }, data: { isActive: false } })],
  ["was deleted", () => prisma.user.delete({ where: { id: adminId } })],
];

it("finds the pages and routes", () => {
  expect(pages.length).toBeGreaterThanOrEqual(5);
  expect(handlers.length).toBeGreaterThanOrEqual(7);
});

describe("a current administrator", () => {
  it.each(pages)("opens %s", async (file) => expect(await open(file)).toBeNull());

  it.each(handlers)("may use %s", async (name, handler) => {
    captureLogs();
    expect((await call(name, handler)).status).toBe(200);
  });
});

describe.each(revocations)("an administrator who %s, with the old login", (_how, revoke) => {
  beforeEach(revoke);

  it.each(pages)("cannot open %s", async (file) => {
    expect(await open(file)).toBe(await endSessionPath("en"));
  });

  it.each(handlers)("cannot use %s", async (name, handler) => {
    const response = await call(name, handler);
    expect(response.status).toBe(403);
    expect(await response.text()).toBe('{"error":"FORBIDDEN"}');

    expect(await prisma.supportRequest.findFirst()).toMatchObject({ status: "OPEN" });
    expect(await prisma.organizationRequest.findFirst()).toMatchObject({ status: "PENDING" });
    expect(await prisma.organization.findUnique({ where: { slug } })).toMatchObject({
      status: "ACTIVE",
    });
  });

  it("does not see a private name in the page title", async () => {
    const params = Promise.resolve({ locale: "en", slug });
    const metadata = await generateMetadata({ children: null, params });
    expectNoneOf(JSON.stringify(metadata), { name: "Private Club" });
  });

  it("reaches the login page instead of a redirect loop", async () => {
    const token = cookieJar.get("token")!.value;
    // The loop this prevents: the middleware trusts the old cookie.
    expect((await visitLogin(token)).headers.get("location")).toBe(`${origin}/en/admin`);

    const response = await end();
    expect(response.headers.get("location")).toBe(`${origin}/en/login`);
    expect(sessionCookie(response)).toMatchObject({ value: "", expires: new Date(0) });
    expect((await visitLogin()).headers.get("location")).toBeNull();
  });
});

describe("changing the role back or forward", () => {
  const setRole = (role: "USER" | "SUPER_ADMIN") =>
    prisma.user.update({ where: { id: adminId }, data: { role } });

  it("a former administrator logs in again as a user", async () => {
    await setRole("USER");
    const response = await login(post({ email, password: PASSWORD }));
    expect(await response.json()).toMatchObject({ role: "USER", redirectTo: "/dashboard" });
  });

  it("a new administrator needs a new login", async () => {
    await setRole("USER");
    const old = await signToken({ userId: adminId, role: "USER" });
    await setRole("SUPER_ADMIN");
    cookieJar.set("token", old);
    expect(await open(pages[0])).toBe(await endSessionPath("en"));
    expect((await call(...handlers[0])).status).toBe(403);
  });
});

describe("ending a revoked session", () => {
  it.each([
    ["a current administrator", () => cookieJar.get("token")!.value],
    ["an ordinary user", async () => {
      const user = await prisma.user.findUniqueOrThrow({ where: { email: "applicant@zonter.test" } });
      return signToken({ userId: user.id, role: "USER" });
    }],
  ])("does not sign out %s", async (_who, token) => {
    cookieJar.set("token", await token());
    const response = await end();
    expect(response.headers.get("location")).toBe(`${origin}/en/login`);
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it.each(["api", "//evil.test", "https://evil.test", "../admin", ""])(
    "never redirects to another place: %s",
    async (locale) => {
      expect((await end(locale)).headers.get("location")).toBe(`${origin}/uz/login`);
    }
  );
});

it("nobody gets in while the role cannot be read", async () => {
  vi.spyOn(prisma.user, "findUnique").mockRejectedValue(new Error(email));
  const logs = captureLogs();
  await expect(open(pages[0])).rejects.toThrow();
  for (const [name, handler] of handlers) {
    const response = await call(name, handler);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "SERVICE_UNAVAILABLE" });
  }
  expectNoneOf(logs.text(), { email });
});
