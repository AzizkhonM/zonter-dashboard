import { readdirSync, readFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";
import { SignJWT } from "jose";
import { NextRequest } from "next/server";
import { createTranslator } from "next-intl";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ErrorPage from "@/app/[locale]/error";
import { generateMetadata } from "@/app/[locale]/(admin)/admin/organizations/[slug]/layout";
import DashboardLayout from "@/app/[locale]/(dashboard)/layout";
import { GET as endRevokedSession } from "@/app/api/auth/end-revoked-session/route";
import { GET as me } from "@/app/api/auth/me/route";
import { checkAccount, endSessionPath } from "@/lib/account-access";
import { signToken } from "@/lib/jwt";
import { deriveKey } from "@/lib/pending-registration";
import { prisma } from "@/lib/prisma";
import en from "@/messages/en.json";
import ru from "@/messages/ru.json";
import uz from "@/messages/uz.json";
import middleware from "@/middleware";
import { cookieJar } from "../support/doubles";
import { createUser, sessionCookie } from "../support/helpers";
import { captureLogs, expectNoneOf } from "../support/logs";

const translation = vi.hoisted(() => ({ locale: "en" }));
vi.mock("next-intl/server", () => ({ getTranslations: async () => (key: string) => key }));
vi.mock("next-intl", async (original) => ({
  ...(await original<typeof import("next-intl")>()),
  useTranslations: (namespace: string) =>
    createTranslator({
      locale: translation.locale,
      messages: { en, ru, uz }[translation.locale],
      namespace,
    } as never),
}));

type Role = "USER" | "SUPER_ADMIN";
type Handler = (req: Request, context: object) => Promise<Response>;

const origin = "http://localhost:3000";
const slug = "getting-started";
const params = (locale = "en") => Promise.resolve({ locale, slug, id: "missing" });

const filesIn = (folder: string, name: string, ending = `/${name}`) =>
  readdirSync(folder, { recursive: true, encoding: "utf8" })
    .map((file) => `${folder}/${file.replaceAll("\\", "/")}`)
    .filter((file) => file.endsWith(ending));

// Found by reading the folders, so a new page or route is tested as well.
const pages: [string, Role][] = [
  ...filesIn("app/[locale]/(dashboard)", "page.tsx").map((file): [string, Role] => [file, "USER"]),
  ...filesIn("app/[locale]/(admin)", "page.tsx").map((file): [string, Role] => [file, "SUPER_ADMIN"]),
];

// A new route must use the guard, or be added here on purpose.
const PUBLIC = [
  "auth/[...nextauth]",
  "auth/end-revoked-session",
  "auth/google-confirmation", // A signed cookie from Google sign-in
  "auth/login",
  "auth/logout",
  "auth/otp-expiry",
  "auth/register",
  "auth/resend-otp",
  "auth/verify",
  "cron/organization-applications", // CRON_SECRET
  "cron/support-requests", // CRON_SECRET
  "internal/preview-db-check", // PREVIEW_DB_CHECK_SECRET, temporary
].map((route) => `app/api/${route}/route.ts`);

const routes = filesIn("app/api", "route.ts");
const apis: [string, Role, Handler][] = [];
for (const file of routes.filter((route) => !PUBLIC.includes(route))) {
  const route = (await import(/* @vite-ignore */ `../../${file}`)) as Record<string, Handler>;
  for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
    const role = file.startsWith("app/api/admin/") ? "SUPER_ADMIN" : "USER";
    if (route[method]) apis.push([`${method} ${file}`, role, route[method]]);
  }
}

const call = (name: string, handler: Handler) => {
  const method = name.split(" ")[0];
  const body = method === "GET" ? undefined : "{}";
  return handler(new Request(`${origin}/api`, { method, body }), { params: params() });
};

/** Runs a page like Next.js does. Returns the redirect target, or null. */
async function open(run: () => unknown) {
  try {
    await run();
    return null;
  } catch (error) {
    const digest = String((error as { digest?: string }).digest);
    if (!digest.startsWith("NEXT_REDIRECT;")) throw error;
    return digest.split(";")[2];
  }
}
const openPage = async (file: string, locale?: string) => {
  const { default: page } = await import(/* @vite-ignore */ `../../${file}`);
  return open(() => page({ params: params(locale) }));
};
const openDashboardLayout = () =>
  open(() => DashboardLayout({ children: null, params: params() }));

const follow = (path: string) => endRevokedSession(new Request(`${origin}${path}`));
const visit = (path: string, token: string) =>
  middleware(new NextRequest(`${origin}${path}`, { headers: { cookie: `token=${token}` } }));

/** Exactly what the released version on the main branch puts into the cookie. */
const releasedToken = (userId: string, role?: Role, issued = 0) =>
  new SignJWT({ userId, ...(role && { role }) })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt(Math.floor(Date.now() / 1000) - issued)
    .setExpirationTime(Math.floor(Date.now() / 1000) - issued + 7 * 24 * 60 * 60)
    .sign(new TextEncoder().encode(process.env.JWT_SECRET));

// Nothing listens there, so this is the real error of Prisma without a database.
// It is made once, because every failed connection takes about two seconds.
const offline = new PrismaClient({
  datasourceUrl: "postgresql://hidden-user:hidden-password@127.0.0.1:1/hidden",
});
const outageError: Error = await offline.user.findFirst().then(
  () => Promise.reject(new Error("There should be no database here.")),
  (error) => error
);
await offline.$disconnect();
const stopDatabase = () => vi.spyOn(prisma.user, "findUnique").mockRejectedValue(outageError);

const ids = {} as Record<Role, string>;
const other = { USER: "SUPER_ADMIN", SUPER_ADMIN: "USER" } as const;

async function signInAs(role: Role) {
  const token = await signToken({ userId: ids[role], role });
  cookieJar.set("token", token);
  return token;
}

beforeEach(async () => {
  translation.locale = "en";
  ids.USER = (await createUser()).id;
  ids.SUPER_ADMIN = (await createUser({ email: "admin@zonter.test", role: "SUPER_ADMIN" })).id;
});
afterEach(() => vi.restoreAllMocks());

it("knows every page and route", () => {
  expect(pages.length).toBeGreaterThanOrEqual(11);
  expect(apis.length).toBeGreaterThanOrEqual(14);
  expect(PUBLIC.filter((file) => !routes.includes(file))).toEqual([]);
});

const revocations: [string, number, string, (role: Role) => Promise<unknown>][] = [
  ["deleted", 404, "USER_NOT_FOUND", (role) => prisma.user.delete({ where: { id: ids[role] } })],
  [
    "inactive",
    403,
    "FORBIDDEN",
    (role) => prisma.user.update({ where: { id: ids[role] }, data: { isActive: false } }),
  ],
  [
    "given another role",
    403,
    "FORBIDDEN",
    (role) => prisma.user.update({ where: { id: ids[role] }, data: { role: other[role] } }),
  ],
];

describe.each(revocations)("an account that was %s", (_how, status, error, revoke) => {
  it.each(pages)("cannot open %s", async (file, role) => {
    await signInAs(role);
    await revoke(role);
    expect(await openPage(file)).toMatch(
      /^\/api\/auth\/end-revoked-session\?locale=en&proof=[0-9a-f]{64}$/
    );
  });

  it.each(apis)("cannot use %s", async (name, role, handler) => {
    await signInAs(role);
    await revoke(role);
    const response = await call(name, handler);
    // Administrators always get the same answer.
    expect(response.status).toBe(role === "USER" ? status : 403);
    expect(await response.json()).toMatchObject({ error: role === "USER" ? error : "FORBIDDEN" });
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it.each(["USER", "SUPER_ADMIN"] as const)(
    "reaches the login page as %s instead of a redirect loop",
    async (role) => {
      const token = await signInAs(role);
      await revoke(role);
      const home = role === "USER" ? "/en/dashboard" : "/en/admin";
      // The loop this prevents: the middleware trusts the old cookie.
      expect((await visit("/en/login", token)).headers.get("location")).toBe(`${origin}${home}`);

      const file = pages.find(([, owner]) => owner === role)![0];
      const response = await follow((await openPage(file))!);
      expect(response.headers.get("location")).toBe(`${origin}/en/login`);
      expect(sessionCookie(response)).toMatchObject({ value: "", expires: new Date(0) });
    }
  );

  it("cannot open the dashboard menu", async () => {
    await signInAs("USER");
    await revoke("USER");
    expect(await openDashboardLayout()).toContain("/api/auth/end-revoked-session?");
  });
});

// The session has one role and the route requires the other one. The account is
// still checked first, so the answer is the same as on the person's own routes.
describe.each(["USER", "SUPER_ADMIN"] as const)("a %s session on the other role's routes", (role) => {
  const otherPages = pages.filter(([, owner]) => owner !== role);
  // The other API routes accept both roles.
  const adminApis = apis.filter(([, owner]) => owner === "SUPER_ADMIN");

  it.each(revocations)("ends when the account was %s", async (_how, _status, _error, revoke) => {
    await signInAs(role);
    await revoke(role);
    for (const [file] of otherPages) {
      expect(await openPage(file), file).toBe(await endSessionPath("en"));
    }
    for (const [name, , handler] of adminApis) {
      const response = await call(name, handler);
      expect(response.status, name).toBe(403);
      expect(await response.json(), name).toEqual({ error: "FORBIDDEN" });
    }
  });

  it("is only refused while the account is unchanged", async () => {
    await signInAs(role);
    const lookup = vi.spyOn(prisma.user, "findUnique");
    for (const [file] of otherPages) {
      lookup.mockClear();
      expect(await openPage(file), file).toBe("/en/login");
      expect(lookup, file).toHaveBeenCalledOnce();
    }
    if (role === "SUPER_ADMIN") return;
    for (const [name, , handler] of adminApis) {
      lookup.mockClear();
      expect((await call(name, handler)).status, name).toBe(403);
      expect(lookup, name).toHaveBeenCalledOnce();
    }
  });

  it("is neither refused nor ended during a database outage", async () => {
    await signInAs(role);
    stopDatabase();
    captureLogs();
    for (const [file] of otherPages) {
      await expect(openPage(file), file).rejects.toThrow("SERVICE_UNAVAILABLE");
    }
    for (const [name, , handler] of adminApis) {
      expect((await call(name, handler)).status, name).toBe(503);
    }
  });
});

// The only route that an account may use without a confirmation, to give it.
const CONFIRM_AGE = "POST app/api/auth/confirm-age/route.ts";
const removeConfirmation: [string, () => Promise<unknown>][] = [
  ["no confirmation", () => prisma.policyAcceptance.deleteMany()],
  [
    "only a confirmation of an older version",
    () => prisma.policyAcceptance.updateMany({ data: { version: "0" } }),
  ],
  [
    "only an acceptance of another policy",
    () => prisma.policyAcceptance.updateMany({ data: { type: "TERMS_OF_SERVICE" } }),
  ],
  [
    "only somebody else's confirmation",
    async () => {
      const { id } = await createUser({ email: "other@zonter.test" }, { ageConfirmed: false });
      await prisma.policyAcceptance.deleteMany({ where: { userId: ids.SUPER_ADMIN } });
      await prisma.policyAcceptance.updateMany({ data: { userId: id } });
    },
  ],
];

describe.each(removeConfirmation)("an active account with %s", (_what, remove) => {
  /** Everything that the pages and routes could do after the check. */
  const watchQueries = () => {
    const spies = [vi.spyOn(prisma, "$transaction"), vi.spyOn(prisma.user, "update")];
    for (const model of [
      prisma.organization,
      prisma.organizationMember,
      prisma.organizationRequest,
      prisma.supportRequest,
    ]) {
      const queries = model as unknown as Record<"findMany" | "findFirst" | "findUnique" | "create" | "update", () => Promise<unknown>>;
      for (const method of ["findMany", "findFirst", "findUnique", "create", "update"] as const)
        spies.push(vi.spyOn(queries, method) as never);
    }
    return () => spies.forEach((spy) => expect(spy).not.toHaveBeenCalled());
  };

  it("is led to the confirmation by every page, which reads nothing else", async () => {
    await remove();
    const lookup = vi.spyOn(prisma.user, "findUnique");
    const expectNoQuery = watchQueries();
    for (const [file, role] of pages) {
      // The largest age of a session from the released version.
      cookieJar.set("token", await releasedToken(ids[role], role, 7 * 24 * 60 * 60 - 60));
      for (const locale of ["uz", "en", "ru"]) {
        lookup.mockClear();
        expect(await openPage(file, locale), file).toBe(`/${locale}/confirm-age`);
        expect(lookup, file).toHaveBeenCalledOnce();
      }
      expect(await openPage(file, "a.b"), file).toBe("/uz/confirm-age");
    }
    await signInAs("USER");
    expect(await openDashboardLayout()).toBe("/en/confirm-age");
    expectNoQuery();
  });

  it("is refused by every route, which reads and changes nothing else", async () => {
    await remove();
    expect(apis.map(([name]) => name)).toContain(CONFIRM_AGE);
    const lookup = vi.spyOn(prisma.user, "findUnique");
    const expectNoQuery = watchQueries();
    for (const [name, role, handler] of apis.filter(([name]) => name !== CONFIRM_AGE)) {
      await signInAs(role);
      lookup.mockClear();
      const response = await call(name, handler);
      expect(response.status, name).toBe(403);
      expect(await response.json(), name).toEqual({
        ...(/auth\/(me|profile)\//.test(name) && { user: null }),
        ...(name.includes("auth/me/") && { step: "age_confirmation_required" }),
        error: "AGE_CONFIRMATION_REQUIRED",
      });
      expect(response.headers.getSetCookie(), name).toEqual([]);
      expect(response.headers.get("cache-control"), name).toBe(
        role === "SUPER_ADMIN" ? "private, no-store" : null
      );
      expect(lookup, name).toHaveBeenCalledOnce();
    }
    expectNoQuery();
  });

  it("is not told the title of an organization", async () => {
    await remove();
    await signInAs("SUPER_ADMIN");
    expect(await generateMetadata({ children: null, params: params() })).toEqual({
      title: "Organization | Zonter",
    });
  });

  it.each(revocations)("and that was %s is refused, not asked", async (_how, status, error, revoke) => {
    await remove();
    for (const role of ["USER", "SUPER_ADMIN"] as const) {
      await signInAs(role);
      await revoke(role);
      for (const [file] of pages.filter(([, owner]) => owner === role)) {
        expect(await openPage(file), file).toBe(await endSessionPath("en"));
      }
      for (const [name, , handler] of apis.filter(([, owner]) => owner === role)) {
        const response = await call(name, handler);
        expect(response.status, name).toBe(role === "USER" ? status : 403);
        expect((await response.json()).error, name).toBe(role === "USER" ? error : "FORBIDDEN");
      }
    }
  });
});

describe("the order of the account checks", () => {
  it.each(["USER", "SUPER_ADMIN"] as const)("asks for the age last when %s is required", async (required) => {
    await prisma.policyAcceptance.deleteMany();
    const session = { userId: ids.USER, role: "USER" };
    await signInAs("USER");
    expect(await checkAccount(required)).toEqual(
      required === "USER"
        ? { status: "age-unconfirmed", session, email: "player@zonter.test" }
        : { status: "wrong-role", session }
    );
  });

  const set = (data: { role?: Role; isActive?: boolean }) =>
    prisma.user.update({ where: { id: ids.USER }, data });

  it.each([undefined, "USER", "SUPER_ADMIN"] as const)("when %s is required", async (required) => {
    const session = { userId: ids.USER, role: "USER" };
    await signInAs("USER");
    expect(await checkAccount(required)).toEqual({
      status: required === "SUPER_ADMIN" ? "wrong-role" : "active",
      session,
    });
    await set({ role: "SUPER_ADMIN" });
    expect(await checkAccount(required)).toEqual({ status: "role-changed", session });
    await set({ isActive: false });
    expect(await checkAccount(required)).toEqual({ status: "inactive", session });
    await prisma.user.delete({ where: { id: ids.USER } });
    expect(await checkAccount(required)).toEqual({ status: "missing", session });
  });
});

it("getAdmin() is used only for a page title", () => {
  // It hides a database failure, so it must not decide about access.
  const users = ["app", "components", "lib"]
    .flatMap((folder) => [...filesIn(folder, "", ".ts"), ...filesIn(folder, "", ".tsx")])
    .filter((file) => /\bgetAdmin\b/.test(readFileSync(file, "utf8")));
  expect(users.sort()).toEqual([
    "app/[locale]/(admin)/admin/organizations/[slug]/layout.tsx",
    "lib/page-auth.ts",
  ]);
});

describe("the address that ends a revoked session", () => {
  const attacks: [string, () => Promise<string> | string][] = [
    ["without a proof", () => "/api/auth/end-revoked-session?locale=en"],
    ["with an empty proof", () => "/api/auth/end-revoked-session?locale=en&proof="],
    ["with a made-up proof", () => `/api/auth/end-revoked-session?locale=en&proof=${"0".repeat(64)}`],
    [
      "with the attacker's own proof",
      async () => {
        const victim = cookieJar.get("token")!.value;
        cookieJar.set("token", await signToken({ userId: "attacker", role: "USER" }));
        const path = await endSessionPath("en");
        cookieJar.set("token", victim);
        return path;
      },
    ],
  ];

  it.each(attacks)("does nothing %s, even for a revoked session", async (_how, link) => {
    const token = await signInAs("USER");
    await prisma.user.delete({ where: { id: ids.USER } });
    const path = await link();
    const lookup = vi.spyOn(prisma.user, "findUnique");
    const response = await follow(path);
    expect(response.headers.get("location")).toBe(`${origin}/en/login`);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(lookup).not.toHaveBeenCalled();

    // The person is not stuck: the next page makes a link that works.
    expect((await visit("/en/login", token)).headers.get("location")).toBe(`${origin}/en/dashboard`);
    const next = await follow((await openPage(pages[0][0]))!);
    expect(sessionCookie(next)?.value).toBe("");
  });

  it.each(["USER", "SUPER_ADMIN"] as const)(
    "keeps the session of an active %s, even with a valid proof",
    async (role) => {
      await signInAs(role);
      const response = await follow(await endSessionPath("en"));
      expect(response.headers.get("location")).toBe(`${origin}/en/login`);
      expect(response.headers.getSetCookie()).toEqual([]);
    }
  );

  const situations: [string, string, () => Promise<unknown>][] = [
    ["an active session", "/en/login", async () => {}],
    ["a revoked session", "/en/login", () => prisma.user.delete({ where: { id: ids.USER } })],
    ["a database outage", "/en/dashboard", async () => stopDatabase()],
  ];

  it.each(situations)("is not stored, sent on or logged with %s", async (_case, target, prepare) => {
    const token = await signInAs("USER");
    const logs = captureLogs();
    const path = await endSessionPath("en");
    const proof = new URL(path, origin).searchParams.get("proof")!;
    await prepare();
    // Also without a proof: the headers do not depend on the outcome.
    for (const [address, location] of [[path, target], [path.replace(proof, ""), "/en/login"]]) {
      const response = await follow(address);
      expect(response.headers.get("location")).toBe(`${origin}${location}`);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    }
    // The page that makes the link logs nothing about it either.
    await openPage(pages[0][0]).catch(() => {});
    expectNoneOf(logs.text(), { proof, token });
  });

  it("does not log the proof when something fails unexpectedly", async () => {
    const token = await signInAs("USER");
    const path = await endSessionPath("en");
    const proof = new URL(path, origin).searchParams.get("proof")!;
    vi.spyOn(cookieJar, "get").mockImplementation(() => {
      throw new Error(`${origin}${path} ${token}`);
    });
    const logs = captureLogs();
    await logs.run(() => follow(path));
    expect(logs.text()).toContain("END_REVOKED_SESSION_ERROR");
    expectNoneOf(logs.text(), { proof, token });
  });

  it("uses a proof that is not the login token or signed with its key", async () => {
    const token = await signInAs("USER");
    const path = await endSessionPath("en");
    expect(path).not.toContain(token);
    expect(deriveKey("end-revoked-session")).not.toEqual(deriveKey("pending-registration"));
  });
});

describe("sessions from the released version", () => {
  it.each(["USER", "SUPER_ADMIN"] as const)("keep working for %s", async (role) => {
    captureLogs();
    const sixDays = 6 * 24 * 60 * 60;
    cookieJar.set("token", await releasedToken(ids[role], role, sixDays));
    for (const [file] of pages.filter(([, owner]) => owner === role)) {
      expect(await openPage(file), file).toBeNull();
    }
    for (const [name, , handler] of apis.filter(([, owner]) => owner === role)) {
      const response = await call(name, handler);
      // The empty body is refused later, by the route itself.
      expect([401, 403, 503], name).not.toContain(response.status);
      expect(response.headers.getSetCookie()).toEqual([]);
    }
  });

  it("without a role or after seven days are refused, as before", async () => {
    const eightDays = 8 * 24 * 60 * 60;
    for (const token of [
      await releasedToken(ids.USER),
      await releasedToken(ids.USER, "USER", eightDays),
    ]) {
      cookieJar.set("token", token);
      expect((await me()).status).toBe(401);
      expect(await openPage(pages[0][0])).toBe("/en/login");
    }
  });
});

describe("while the database is unavailable", () => {
  const secrets = { user: "hidden-user", password: "hidden-password", address: "127.0.0.1" };

  it("is tested with a real connection error", () => {
    expect(outageError.message).toContain("Can't reach database server at `127.0.0.1:1`");
  });

  it.each(pages)("%s shows the error page and works again later", async (file, role) => {
    const token = await signInAs(role);
    const outage = stopDatabase();
    const logs = captureLogs();
    // Not a redirect, so Next.js shows app/[locale]/error.tsx.
    const failure = await openPage(file).catch((error: Error) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe("SERVICE_UNAVAILABLE");
    expect(logs.text()).toContain("ACCOUNT_CHECK_FAILED");
    expectNoneOf(logs.text() + (failure as Error).stack, secrets);

    outage.mockRestore();
    expect(cookieJar.get("token")?.value).toBe(token);
    expect(await openPage(file)).toBeNull();
  });

  it.each(apis)("%s answers 503 and works again later", async (name, role, handler) => {
    const token = await signInAs(role);
    const outage = stopDatabase();
    const logs = captureLogs();
    const response = await call(name, handler);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: "SERVICE_UNAVAILABLE" });
    expect(response.headers.getSetCookie()).toEqual([]);
    expectNoneOf(logs.text(), secrets);

    outage.mockRestore();
    expect(cookieJar.get("token")?.value).toBe(token);
    expect([401, 403, 503]).not.toContain((await call(name, handler)).status);
  });

  it("the dashboard menu is not shown", async () => {
    await signInAs("USER");
    stopDatabase();
    captureLogs();
    await expect(openDashboardLayout()).rejects.toThrow("SERVICE_UNAVAILABLE");
  });

  it("the page title stays general", async () => {
    await signInAs("SUPER_ADMIN");
    stopDatabase();
    captureLogs();
    expect(await generateMetadata({ children: null, params: params() })).toEqual({
      title: "Organization | Zonter",
    });
  });

  it.each([
    ["USER", "/en/dashboard"],
    ["SUPER_ADMIN", "/en/admin"],
  ] as const)("no session of %s ends, revoked or not", async (role, home) => {
    await signInAs(role);
    await prisma.user.delete({ where: { id: ids[role] } });
    const path = await endSessionPath("en");
    const outage = stopDatabase();
    captureLogs();
    const response = await follow(path);
    // Back to the page that offers to try again.
    expect(response.headers.get("location")).toBe(`${origin}${home}`);
    expect(response.headers.getSetCookie()).toEqual([]);

    outage.mockRestore();
    expect(sessionCookie(await follow(path))?.value).toBe("");
  });

  it("an invalid cookie is still an invalid cookie", async () => {
    stopDatabase();
    cookieJar.set("token", "not-a-token");
    expect((await me()).status).toBe(401);
    expect(await openPage(pages[0][0])).toBe("/en/login");
  });
});

describe("the error page", () => {
  it.each(Object.entries({ en, ru, uz }))("offers to try again in %s", (locale, messages) => {
    translation.locale = locale;
    const retry = vi.fn();
    const page = ErrorPage({ retry }) as ReactElement<{ children: ReactElement<{ onClick(): void }>[] }>;
    const html = renderToStaticMarkup(page);
    for (const text of Object.values(messages.common.errorPage)) expect(html).toContain(text);
    page.props.children[2].props.onClick();
    expect(retry).toHaveBeenCalledOnce();
  });
});

describe("the answer of /api/auth/me", () => {
  const answer = async () => {
    const response = await me();
    return [response.status, await response.json()];
  };

  it("keeps its fields for a visitor, a bad cookie and a user", async () => {
    expect(await answer()).toEqual([401, { user: null, step: "no_token" }]);
    cookieJar.set("token", "not-a-token");
    expect(await answer()).toEqual([401, { user: null, step: "invalid_token" }]);
    await signInAs("USER");
    expect(await answer()).toEqual([
      200,
      {
        user: {
          id: ids.USER,
          email: "player@zonter.test",
          name: "Test Player",
          role: "USER",
          organizationMembers: [],
          organizationRequests: [],
        },
        step: "ok",
      },
    ]);
  });

  it("has a step for every refusal", async () => {
    captureLogs();
    await signInAs("USER");
    const outage = stopDatabase();
    expect(await answer()).toEqual([
      503,
      { user: null, step: "service_unavailable", error: "SERVICE_UNAVAILABLE" },
    ]);
    outage.mockRestore();
    await prisma.user.update({ where: { id: ids.USER }, data: { isActive: false } });
    expect(await answer()).toEqual([403, { user: null, step: "forbidden", error: "FORBIDDEN" }]);
    await prisma.user.delete({ where: { id: ids.USER } });
    expect(await answer()).toEqual([
      404,
      { user: null, step: "user_not_found", error: "USER_NOT_FOUND" },
    ]);
  });
});
