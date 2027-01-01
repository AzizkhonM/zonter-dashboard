import { Prisma, type User } from "@prisma/client";
import { NextRequest } from "next/server";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AdminPage from "@/app/[locale]/(admin)/admin/page";
import ConfirmAgePage from "@/app/[locale]/(auth)/confirm-age/page";
import ProfilePage from "@/app/[locale]/(dashboard)/dashboard/profile/page";
import { POST as confirmRoute } from "@/app/api/auth/confirm-age/route";
import { GET as endRevokedSession } from "@/app/api/auth/end-revoked-session/route";
import { POST as login } from "@/app/api/auth/login/route";
import { POST as logout } from "@/app/api/auth/logout/route";
import { GET as me } from "@/app/api/auth/me/route";
import { ageConfirmationFor } from "@/lib/account-access";
import { signToken } from "@/lib/jwt";
import { AGE_POLICY } from "@/lib/policy-acceptance";
import { prisma } from "@/lib/prisma";
import en from "@/messages/en.json";
import ru from "@/messages/ru.json";
import uz from "@/messages/uz.json";
import middleware from "@/middleware";
import { cookieJar } from "../support/doubles";
import { keepCookies } from "../support/google";
import {
  ageAcceptance,
  createUser,
  logoutRequest,
  PASSWORD,
  post,
  sessionCookie,
  signTestToken,
} from "../support/helpers";
import { changeWhileWaiting } from "../support/locks";
import { captureLogs, expectNoneOf } from "../support/logs";

vi.mock("next-intl/server", () => ({ getTranslations: async () => (key: string) => key }));

const origin = "http://localhost:3000";
const roles = ["USER", "SUPER_ADMIN"] as const;
type Role = (typeof roles)[number];
const HOME = { USER: "/dashboard", SUPER_ADMIN: "/admin" };
type Shown = { email: string; home: string; confirmation: string };
type Page = (props: { params: Promise<{ locale: string }> }) => Promise<unknown>;

const accounts = {} as Record<Role, User>;

/** Two accounts from before the confirmation was asked. */
beforeEach(async () => {
  const before = { ageConfirmed: false };
  accounts.USER = await createUser({}, before);
  accounts.SUPER_ADMIN = await createUser({ email: "admin@zonter.test", role: "SUPER_ADMIN" }, before);
});
afterEach(() => vi.restoreAllMocks());

async function signInAs(role: Role) {
  const token = await signToken({ userId: accounts[role].id, role });
  cookieJar.set("token", token);
  return token;
}

/** Runs a page like Next.js does. Returns what it shows, or where it leads. */
async function open(page: Page, locale = "en") {
  try {
    return { shown: (await page({ params: Promise.resolve({ locale }) })) as ReactElement<Shown> };
  } catch (error) {
    const digest = String((error as { digest?: string }).digest);
    if (!digest.startsWith("NEXT_REDIRECT;")) throw error;
    return { redirect: digest.split(";")[2] };
  }
}
const openForm = async () => (await open(ConfirmAgePage)).shown!.props;

const send = (confirmation: string, changes: object = {}) =>
  confirmRoute(
    post({ confirmation, version: AGE_POLICY.version, locale: "ru", ageConfirmed: true, ...changes })
  );

const acceptances = () =>
  prisma.policyAcceptance.findMany({ orderBy: [{ version: "asc" }, { id: "asc" }] });
const users = () => prisma.user.findMany({ orderBy: { id: "asc" } });

async function expectRefused(request: () => Promise<Response>, status: number, error: string) {
  const before = [await users(), await acceptances()];
  const response = await request();
  expect([response.status, await response.json()]).toEqual([status, { error }]);
  expect(response.headers.getSetCookie()).toEqual([]);
  expect([await users(), await acceptances()]).toEqual(before);
}

const revocations: [string, number, string, (tx: Prisma.TransactionClient, role: Role) => Promise<unknown>][] = [
  ["deleted", 404, "USER_NOT_FOUND", (tx, role) => tx.user.delete({ where: { id: accounts[role].id } })],
  [
    "inactive",
    403,
    "FORBIDDEN",
    (tx, role) => tx.user.update({ where: { id: accounts[role].id }, data: { isActive: false } }),
  ],
  [
    "given another role",
    403,
    "FORBIDDEN",
    (tx, role) =>
      tx.user.update({
        where: { id: accounts[role].id },
        data: { role: role === "USER" ? "SUPER_ADMIN" : "USER" },
      }),
  ],
];

describe.each(roles)("an active %s without a confirmation", (role) => {
  const home = { USER: ProfilePage, SUPER_ADMIN: AdminPage }[role] as Page;

  it("confirms, keeps the session and continues", async () => {
    const token = await signInAs(role);
    const before = await users();
    expect(await open(home)).toEqual({ redirect: "/en/confirm-age" });

    const shown = await openForm();
    expect(shown).toEqual({
      email: accounts[role].email,
      home: HOME[role],
      confirmation: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    const response = await send(shown.confirmation);
    expect([response.status, await response.json()]).toEqual([200, { success: true }]);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(cookieJar.get("token")!.value).toBe(token);

    const saved = await acceptances();
    expect(saved).toEqual([
      expect.objectContaining({ ...ageAcceptance, userId: accounts[role].id, locale: "RU" }),
    ]);
    expect(Math.abs(Date.now() - saved[0].acceptedAt.getTime())).toBeLessThan(5_000);
    expect(await users()).toEqual(before);
    expect((await open(home)).redirect).toBeUndefined();
    expect((await me()).status).toBe(200);
    expect(await open(ConfirmAgePage)).toEqual({ redirect: `/en${HOME[role]}` });
  });

  it("can use a session that is almost seven days old, but no older one", async () => {
    const session = { userId: accounts[role].id, role };
    cookieJar.set("token", await signTestToken(session, { expiresAt: Date.now() + 5_000 }));
    const { confirmation } = await openForm();
    cookieJar.set("token", await signTestToken(session, { expiresAt: Date.now() - 5_000 }));
    expect(await open(ConfirmAgePage)).toEqual({ redirect: "/en/login" });
    await expectRefused(() => send(confirmation), 401, "INVALID_TOKEN");
    cookieJar.set("token", await signTestToken(session, { expiresAt: Date.now() + 5_000 }));
    expect((await send(confirmation)).status).toBe(200);
  });

  it("can log out instead, and nothing is saved", async () => {
    await signInAs(role);
    const { confirmation } = await openForm();
    const response = keepCookies(await logout(logoutRequest("same-origin")));
    expect(sessionCookie(response)?.value).toBe("");
    expect(await acceptances()).toEqual([]);
    expect(await open(home)).toEqual({ redirect: "/en/login" });
    expect(await open(ConfirmAgePage)).toEqual({ redirect: "/en/login" });
    await expectRefused(() => send(confirmation), 401, "UNAUTHORIZED");
  });

  it.each(revocations)("cannot confirm once it is %s", async (_how, status, error, revoke) => {
    await signInAs(role);
    const { confirmation } = await openForm();
    await revoke(prisma, role);
    await expectRefused(() => send(confirmation), status, error);
    expect((await open(ConfirmAgePage)).redirect).toContain("/api/auth/end-revoked-session?");
  });

  it.each(revocations)("cannot confirm if it is %s while the request waits", async (_how, status, error, revoke) => {
    await signInAs(role);
    const { confirmation } = await openForm();
    const response = await changeWhileWaiting(
      accounts[role].id,
      () => send(confirmation),
      (tx) => revoke(tx, role)
    );
    expect([response.status, await response.json()]).toEqual([status, { error }]);
    expect(await acceptances()).toEqual([]);
  });

  it("is asked after logging in, as the login itself stays the same", async () => {
    const { email } = accounts[role];
    const response = keepCookies(await login(post({ email, password: PASSWORD })));
    expect(await response.json()).toMatchObject({ success: true, redirectTo: HOME[role] });
    expect(await open(home)).toEqual({ redirect: "/en/confirm-age" });
    expect(await acceptances()).toEqual([]);
  });
});

describe("the confirmation", () => {
  let confirmation: string;
  beforeEach(async () => {
    await signInAs("USER");
    ({ confirmation } = await openForm());
  });

  it.each([undefined, null, false, "true", 1, "", {}, [true]])("does not accept %j", (ageConfirmed) =>
    expectRefused(() => send(confirmation, { ageConfirmed }), 400, "AGE_CONFIRMATION_REQUIRED")
  );

  it.each(["same-site", "cross-site", "none"])("is refused from a %s request", async (site) => {
    const request = post({ confirmation, version: "1", locale: "en", ageConfirmed: true });
    request.headers.set("sec-fetch-site", site);
    await expectRefused(() => confirmRoute(request), 403, "FORBIDDEN");
  });

  it("needs JSON, all fields and a known language", async () => {
    const form = new Request(`${origin}/api`, { method: "POST", body: "ageConfirmed=true" });
    await expectRefused(() => confirmRoute(form), 415, "INVALID_REQUEST");
    for (const changes of [
      { confirmation: undefined },
      { version: undefined },
      { version: 1 },
      { locale: undefined },
      { locale: "de" },
    ]) {
      await expectRefused(() => send(confirmation, changes), 400, "INVALID_REQUEST");
    }
  });

  it("takes the account only from the session", async () => {
    const other = accounts.SUPER_ADMIN.id;
    expect((await send(confirmation, { userId: other, id: other, email: "admin@zonter.test" })).status).toBe(200);
    expect(await acceptances()).toMatchObject([{ userId: accounts.USER.id }]);
  });

  it.each(["", "0".repeat(64), "not-a-proof"])("needs the value of the page, not %j", (value) =>
    expectRefused(() => send(value), 409, "ACCOUNT_CHANGED")
  );

  it("does not show the account's ID", () => {
    expect(confirmation).not.toContain(accounts.USER.id);
  });

  it("is saved once by ten simultaneous requests", async () => {
    const answers = await Promise.all(
      Array.from({ length: 10 }, (_, i) => send(confirmation, { locale: ["uz", "en", "ru"][i % 3] }))
    );
    expect(answers.map(({ status }) => status)).toEqual(Array(10).fill(200));
    expect(await acceptances()).toHaveLength(1);
  });

  it("keeps the first record when it is sent again", async () => {
    await send(confirmation);
    const first = await acceptances();
    expect((await send(confirmation, { locale: "en" })).status).toBe(200);
    expect(await acceptances()).toEqual(first);
    // Also then, only a real confirmation is answered with success.
    await expectRefused(() => send(confirmation, { ageConfirmed: false }), 400, "AGE_CONFIRMATION_REQUIRED");
  });

  it.each(["SUPER_ADMIN", "USER"] as const)(
    "of one tab never counts for the %s that signed in with another tab",
    async (role) => {
      const other = role === "USER" ? "SUPER_ADMIN" : "USER";
      await signInAs(other);
      const first = (await openForm()).confirmation;
      await signInAs(role);
      const second = (await openForm()).confirmation;
      expect(second).not.toBe(first);
      await expectRefused(() => send(first), 409, "ACCOUNT_CHANGED");
      // Also if the second account has confirmed already.
      expect((await send(second)).status).toBe(200);
      await expectRefused(() => send(first), 409, "ACCOUNT_CHANGED");
      expect(await acceptances()).toMatchObject([{ userId: accounts[role].id }]);
    }
  );

  it("still counts after the same person has signed in again", async () => {
    cookieJar.set(
      "token",
      await signTestToken({ userId: accounts.USER.id, role: "USER" }, { expiresAt: Date.now() + 99_000 })
    );
    expect((await send(confirmation)).status).toBe(200);
  });
});

describe("a new version of the statement", () => {
  it("is asked again, and an old page cannot confirm it", async () => {
    await signInAs("USER");
    const old = (await openForm()).confirmation;
    await send(old);
    const [first] = await acceptances();

    vi.spyOn(AGE_POLICY, "version", "get").mockReturnValue("2" as never);
    expect(await open(ProfilePage as Page)).toEqual({ redirect: "/en/confirm-age" });
    expect((await me()).status).toBe(403);
    await expectRefused(() => send(old, { version: "1" }), 409, "POLICY_CHANGED");
    // Claiming the new version does not help: the page was made for the old one.
    await expectRefused(() => send(old, { version: "2" }), 409, "ACCOUNT_CHANGED");

    expect((await send((await openForm()).confirmation)).status).toBe(200);
    expect(await acceptances()).toEqual([first, expect.objectContaining({ version: "2" })]);
    expect((await me()).status).toBe(200);
  });
});

describe("a failing database", () => {
  const secret = "hidden-database-detail";
  const lost = new Prisma.PrismaClientKnownRequestError(secret, { code: "P1017", clientVersion: "6" });
  let confirmation: string;
  beforeEach(async () => {
    await signInAs("USER");
    ({ confirmation } = await openForm());
  });

  /** Lets the real transaction run with this work around it. */
  const around = (wrap: (run: () => Promise<unknown>, inside: boolean) => Promise<unknown>) => {
    const run = prisma.$transaction.bind(prisma) as unknown as (
      work: (tx: unknown) => Promise<unknown>,
      options: unknown
    ) => Promise<unknown>;
    return vi.spyOn(prisma, "$transaction").mockImplementation(((
      work: (tx: unknown) => Promise<unknown>,
      options: unknown
    ) => wrap(() => run((tx) => wrap(() => work(tx), true), options), false)) as never);
  };

  it.each([
    ["a lost connection", lost, 503, "SERVICE_UNAVAILABLE"],
    ["another error", new Error(secret), 500, "SERVER_ERROR"],
  ])("saves nothing after %s before the commit", async (_what, error, status, code) => {
    const attempts = around(async (run, inside) => {
      const result = await run();
      if (inside) throw error;
      return result;
    });
    const logs = captureLogs();
    await expectRefused(() => send(confirmation), status, code);
    expect(attempts).toHaveBeenCalledOnce();
    expect(logs.text()).toContain("CONFIRM_AGE_ERROR");
    expectNoneOf(logs.text(), { secret, confirmation });
    expect(await acceptances()).toEqual([]);

    attempts.mockRestore();
    expect((await send(confirmation)).status).toBe(200);
  });

  it("can be asked again if the answer was lost after the commit", async () => {
    const attempts = around(async (run, inside) => {
      const result = await run();
      if (!inside) throw lost;
      return result;
    });
    captureLogs();
    expect((await send(confirmation)).status).toBe(503);
    const saved = await acceptances();
    expect(saved).toHaveLength(1);
    attempts.mockRestore();
    expect((await send(confirmation)).status).toBe(200);
    expect(await acceptances()).toEqual(saved);
  });

  it("never lets anybody in or out without an answer", async () => {
    const lookup = vi.spyOn(prisma.user, "findUnique").mockRejectedValue(lost);
    captureLogs();
    await expectRefused(() => send(confirmation), 503, "SERVICE_UNAVAILABLE");
    await expect(open(ConfirmAgePage)).rejects.toThrow("SERVICE_UNAVAILABLE");
    await expect(open(ProfilePage as Page)).rejects.toThrow("SERVICE_UNAVAILABLE");
    lookup.mockRestore();
    expect((await openForm()).confirmation).toBe(confirmation);
  });
});

describe("following every redirect", () => {
  const pages: Record<string, Page> = {
    "/dashboard": ProfilePage as Page,
    "/admin": AdminPage as Page,
    "/confirm-age": ConfirmAgePage,
  };

  /** Goes on like a browser until a page is shown. Returns all addresses. */
  async function follow(path: string) {
    const visited = [path];
    for (;;) {
      if (visited.length > 8) throw new Error(`A redirect loop: ${visited.join(" > ")}`);
      const address = visited.at(-1)!;
      let next: string | null | undefined;
      if (address.startsWith("/api/")) {
        next = keepCookies(await endRevokedSession(new Request(origin + address))).headers.get("location");
      } else {
        const token = cookieJar.get("token")?.value;
        const headers = token ? { cookie: `token=${token}` } : undefined;
        next = (await middleware(new NextRequest(origin + address, { headers }))).headers.get("location");
        const [, locale = "uz", page] = /^(?:\/(uz|en|ru))?(\/.*)$/.exec(address)!;
        if (!next && pages[page]) next = (await open(pages[page], locale)).redirect;
      }
      if (!next) return visited;
      visited.push(next.replace(origin, ""));
    }
  }
  const end = async (path: string) => (await follow(path)).at(-1);

  const starts = ["/login", "/register", "/dashboard", "/admin", "/confirm-age"];
  const languages = [["/en", "/en"], ["/ru", "/ru"], ["", ""], ["/uz", ""]];

  it.each(roles)("ends at the right page for every %s", async (role) => {
    for (const [prefix, shown] of languages) {
      for (const start of starts) {
        await prisma.policyAcceptance.deleteMany();
        await signInAs(role);
        expect(await end(prefix + start), prefix + start).toBe(`${shown}/confirm-age`);
        await send((await openForm()).confirmation);
        expect(await end(prefix + start), prefix + start).toBe(shown + HOME[role]);
      }
    }
  });

  it("ends at the login page without a session, and with a revoked one", async () => {
    for (const start of ["/en/dashboard", "/en/admin", "/en/confirm-age"]) {
      cookieJar.values.clear();
      expect(await end(start), start).toBe("/en/login");
    }
    for (const role of roles) {
      await prisma.user.update({ where: { id: accounts[role].id }, data: { isActive: false } });
      for (const start of starts) {
        await signInAs(role);
        const visited = await follow(`/en${start}`);
        expect(visited.at(-1), start).toBe("/en/login");
        // The age is never asked for an account that has no access.
        if (start !== "/confirm-age") expect(visited).not.toContain("/en/confirm-age");
        expect(cookieJar.get("token")).toBeUndefined();
      }
    }
  });
});

it("uses a value that no other part of the app accepts", async () => {
  const { id } = accounts.USER;
  expect(ageConfirmationFor(id, "1")).not.toBe(ageConfirmationFor(id, "2"));
  cookieJar.set("token", ageConfirmationFor(id, "1"));
  expect((await me()).status).toBe(401);
});

it.each(Object.entries({ en, ru, uz }))("has all its texts in %s", (_locale, messages) => {
  const { Auth } = messages;
  expect(Object.keys(Auth.confirmAge)).toEqual(["title", "description", "submit", "logout"]);
  for (const text of [
    ...Object.values(Auth.confirmAge),
    Auth.ACCOUNT_CHANGED,
    Auth.POLICY_CHANGED,
    Auth.SERVICE_UNAVAILABLE,
    Auth.AGE_CONFIRMATION_REQUIRED,
    messages.Dashboard.help.support.errors.AGE_CONFIRMATION_REQUIRED,
    messages.Admin.organizationDetails.errors.AGE_CONFIRMATION_REQUIRED,
  ]) expect(text.trim()).not.toBe("");
});
