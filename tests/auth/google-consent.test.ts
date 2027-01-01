import { SignJWT } from "jose";
import type { NextAuthConfig } from "next-auth";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";

const captured = vi.hoisted(() => ({ config: undefined as unknown }));
vi.mock("next-auth", () => ({
  default: (config: unknown) => {
    captured.config = config;
    return {};
  },
}));
vi.mock("next-auth/providers/google", () => ({ default: () => ({}) }));
vi.mock("@/components/auth/GoogleConfirmation", () => ({ default: "confirmation" }));
await import("@/auth");

import ConfirmationPage from "@/app/[locale]/(auth)/register/google/page";
import { DELETE as cancel, POST as confirmation } from "@/app/api/auth/google-confirmation/route";
import { POST as login } from "@/app/api/auth/login/route";
import { GET as me } from "@/app/api/auth/me/route";
import { POST as register } from "@/app/api/auth/register/route";
import { POST as verify } from "@/app/api/auth/verify/route";
import { openGoogleAccount } from "@/lib/google-sign-in";
import { signToken, verifyToken } from "@/lib/jwt";
import { readGoogleSignIn } from "@/lib/pending-google";
import { deriveKey } from "@/lib/pending-registration";
import { prisma } from "@/lib/prisma";
import middleware from "@/middleware";
import en from "@/messages/en.json";
import ru from "@/messages/ru.json";
import uz from "@/messages/uz.json";
import { cookieJar, sendMail } from "../support/doubles";
import { confirmAge, confirmationBody, keepCookies } from "../support/google";
import {
  createCode,
  createUser,
  keepRegistration,
  lastEmailedCode,
  PASSWORD,
  post,
  startRegistration,
} from "../support/helpers";
import { captureLogs, expectNoneOf } from "../support/logs";

const { callbacks } = captured.config as NextAuthConfig;
type SignInParams = Parameters<NonNullable<NonNullable<typeof callbacks>["signIn"]>>[0];

const PENDING = "pending_google";
const CONFIRM = "/register/google";
const email = "player@zonter.test";
const otherEmail = "other@zonter.test";

const googleSignIn = (address = email, name: unknown = "Google Name") =>
  callbacks!.signIn!({
    user: { email: address, name },
    account: { provider: "google", providerAccountId: `google-${address}`, type: "oidc" },
    profile: { email_verified: true },
  } as SignInParams);

const everything = async () => ({
  users: await prisma.user.findMany({ orderBy: { id: "asc" } }),
  codes: await prisma.emailVerification.findMany({ orderBy: { id: "asc" } }),
  acceptances: await prisma.policyAcceptance.findMany({ orderBy: { id: "asc" } }),
});

/** The answer is a refusal, nothing is saved and nobody is signed in. */
async function expectRefused(request: () => Promise<Response>, status: number, error: string) {
  const before = await everything();
  const response = await request();
  expect([response.status, await response.json()]).toEqual([status, { error }]);
  expect(await everything()).toEqual(before);
  expect(response.headers.getSetCookie().join()).not.toMatch(/token=[^;]/);
  expect(cookieJar.get("token")?.value).toBeFalsy();
}

async function expectOpened(response: Response, address = email, locale = "RU") {
  expect(response.status).toBe(200);
  const user = await prisma.user.findUniqueOrThrow({
    where: { email: address },
    include: { policyAcceptances: true },
  });
  expect(user).toMatchObject({ isActive: true, role: "USER", authProvider: "GOOGLE", password: "" });
  expect(user.policyAcceptances).toMatchObject([{ type: "AGE_18_PLUS", version: "1", locale }]);
  expect(await verifyToken(cookieJar.get("token")!.value)).toEqual({ userId: user.id, role: "USER" });
  expect(cookieJar.get(PENDING)).toBeUndefined();
  return user;
}

afterEach(() => vi.restoreAllMocks());

describe("before the confirmation", () => {
  it("a new person has only a short-lived cookie", async () => {
    expect(await googleSignIn()).toBe(CONFIRM);
    expect(await everything()).toEqual({ users: [], codes: [], acceptances: [] });
    expect(cookieJar.get("token")?.value).toBeFalsy();
    expect(cookieJar.values.get(PENDING)!.options).toEqual({
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      path: "/",
      maxAge: 600,
    });
  });

  it("an unverified account is not changed at all", async () => {
    await createUser({ isActive: false });
    await createCode(email, "123456");
    const before = await everything();
    expect(await googleSignIn()).toBe(CONFIRM);
    expect(await everything()).toEqual(before);
  });

  it("the unverified account can still be verified with its own code", async () => {
    await startRegistration(await createUser({ isActive: false }));
    await createCode(email, "123456");
    await googleSignIn();
    expect((await verify(post({ email, code: "123456" }))).status).toBe(200);
  });

  it("the cookie is not a session", async () => {
    await googleSignIn();
    cookieJar.set("token", cookieJar.get(PENDING)!.value);
    expect((await me()).status).toBe(401);
  });

  it("somebody who was signed in here is signed out", async () => {
    const other = await createUser({ email: otherEmail }, { ageConfirmed: false });
    cookieJar.set("token", await signToken({ userId: other.id, role: "USER" }));
    expect(await googleSignIn()).toBe(CONFIRM);
    expect(cookieJar.get("token")!.value).toBe("");
    await expectOpened(await confirmAge());
    expect(await prisma.policyAcceptance.count({ where: { userId: other.id } })).toBe(0);
  });

  it("an active account signs in without this confirmation and is not changed", async () => {
    const before = await createUser({}, { ageConfirmed: false });
    await googleSignIn(otherEmail);
    expect(await googleSignIn()).toBe("/dashboard");
    expect(await everything()).toEqual({ users: [before], codes: [], acceptances: [] });
    // The other person's sign-in no longer waits in this browser.
    expect(cookieJar.get(PENDING)!.value).toBe("");
  });

  it("a very long name still fits into the cookie", async () => {
    await googleSignIn(email, "\u{1F3AE}".repeat(3000));
    expect(cookieJar.get(PENDING)!.value.length).toBeLessThan(3500);
    await expectOpened(await confirmAge());
  });
});

describe("the confirmation", () => {
  it.each(["uz", "en", "ru"])("in %s creates the account and one acceptance", async (locale) => {
    await googleSignIn();
    const user = await expectOpened(await confirmAge({ locale }), email, locale.toUpperCase());
    expect(user.name).toBe("Google Name");
    const age = Date.now() - user.policyAcceptances[0].acceptedAt.getTime();
    expect(Math.abs(age)).toBeLessThan(5_000);
  });

  it.each([undefined, null, false, "true", 1, "", {}, [true]])("refuses ageConfirmed %j", async (ageConfirmed) => {
    await createUser({ isActive: false });
    await googleSignIn();
    await expectRefused(() => confirmAge({ ageConfirmed }), 400, "AGE_CONFIRMATION_REQUIRED");
    // The person can still tick the box.
    await expectOpened(await confirmAge());
  });

  it.each([undefined, null, "", "RU", "fr", "toString", ["ru"]])("refuses the language %j", async (locale) => {
    await googleSignIn();
    await expectRefused(() => confirmAge({ locale }), 400, "INVALID_REQUEST");
  });

  it.each(["0", "2", "", " 1"])("refuses the statement version %j", async (version) => {
    await googleSignIn();
    await expectRefused(() => confirmAge({ version }), 409, "POLICY_CHANGED");
  });

  it.each([undefined, 1, null])("refuses the version %j, which is not text", async (version) => {
    await googleSignIn();
    await expectRefused(() => confirmAge({ version }), 400, "INVALID_REQUEST");
  });

  it("takes the email, name, role and time only from the server", async () => {
    await googleSignIn();
    const forged = { email: otherEmail, name: "Forged", role: "SUPER_ADMIN", acceptedAt: "2000-01-01" };
    const user = await expectOpened(await confirmAge({ ...forged, user: forged }));
    expect(user.name).toBe("Google Name");
    expect(user.policyAcceptances[0].acceptedAt.getFullYear()).toBeGreaterThan(2000);
    expect(await prisma.user.count()).toBe(1);
  });

  it("is refused from another website and as an ordinary form", async () => {
    await googleSignIn();
    const send = async (name: string, value: string) => {
      const request = post(await confirmationBody());
      request.headers.set(name, value);
      return confirmation(request);
    };
    await expectRefused(() => send("sec-fetch-site", "cross-site"), 403, "FORBIDDEN");
    await expectRefused(() => send("sec-fetch-site", "same-site"), 403, "FORBIDDEN");
    await expectRefused(() => send("content-type", "text/plain"), 415, "INVALID_REQUEST");
    await expectOpened(keepCookies(await send("sec-fetch-site", "same-origin")));
  });

  it("works for the next Google sign-in without asking again", async () => {
    await googleSignIn();
    const { id } = await expectOpened(await confirmAge());
    expect(await googleSignIn()).toBe("/dashboard");
    expect((await verifyToken(cookieJar.get("token")!.value)).userId).toBe(id);
    expect(await prisma.policyAcceptance.count()).toBe(1);
  });
});

describe("the pending cookie", () => {
  const expired = [401, "GOOGLE_SESSION_EXPIRED"] as const;
  const claims = { email, name: "Google Name" };
  const sign = (change: (jwt: SignJWT) => SignJWT, secret: Uint8Array = deriveKey("pending-google")) =>
    change(
      new SignJWT(claims)
        .setProtectedHeader({ alg: "HS256" })
        .setAudience("pending-google")
        .setJti("known-id")
        .setExpirationTime("10m")
    ).sign(secret);
  const same = (jwt: SignJWT) => jwt;

  it("is accepted when it is signed like this", async () => {
    cookieJar.set(PENDING, await sign(same));
    await expectOpened(await confirmAge({ confirmation: "known-id" }));
  });

  it.each<[string, () => string | Promise<string>]>([
    ["missing", () => ""],
    ["nonsense", () => "not-a-token"],
    ["expired", () => sign((jwt) => jwt.setExpirationTime(Math.floor(Date.now() / 1000) - 1))],
    ["for another audience", () => sign((jwt) => jwt.setAudience("pending-registration"))],
    ["signed with the login key", () => sign(same, new TextEncoder().encode(process.env.JWT_SECRET))],
    ["signed with the registration key", () => sign(same, deriveKey("pending-registration"))],
    ["a session", () => signToken({ userId: "known-id", role: "USER" })],
    [
      "changed",
      async () => {
        const [header, , signature] = (await sign(same)).split(".");
        const payload = { ...claims, email: otherEmail, aud: "pending-google", jti: "known-id", exp: 9999999999 };
        return [header, Buffer.from(JSON.stringify(payload)).toString("base64url"), signature].join(".");
      },
    ],
  ])("is refused when it is %s", async (_how, token) => {
    cookieJar.set(PENDING, await token());
    await expectRefused(() => confirmAge({ confirmation: "known-id" }), ...expired);
  });

  it("ends after ten minutes", async () => {
    await googleSignIn();
    const waiting = await confirmationBody();
    const now = Date.now();
    vi.useFakeTimers({ now: now + 9 * 60_000, toFake: ["Date"] });
    expect(await readGoogleSignIn()).not.toBeNull();
    vi.setSystemTime(now + 10 * 60_000 + 1_000);
    expect(await readGoogleSignIn()).toBeNull();
    const response = await confirmation(post(waiting));
    vi.useRealTimers();
    expect(response.status).toBe(401);
    expect(await prisma.user.count()).toBe(0);
  });

  it("is not a registration cookie, and a registration cookie is not this one", async () => {
    await startRegistration(await createUser({ isActive: false }));
    cookieJar.set(PENDING, cookieJar.get("pending_registration")!.value);
    await expectRefused(() => confirmAge(), ...expired);
    await googleSignIn();
    cookieJar.set("pending_registration", cookieJar.get(PENDING)!.value);
    await expectRefused(
      () => verify(post({ email, code: "123456" })),
      401,
      "REGISTRATION_SESSION_EXPIRED"
    );
  });

  it("does not count for the person of another tab", async () => {
    await googleSignIn();
    const firstTab = await confirmationBody();
    await googleSignIn(otherEmail);
    await expectRefused(() => confirmAge(firstTab), ...expired);
    await expectOpened(await confirmAge(), otherEmail);
    expect(await prisma.user.count()).toBe(1);
  });

  it("belongs to one answer, even for the same person", async () => {
    await googleSignIn();
    const first = await confirmationBody();
    await googleSignIn();
    await expectRefused(() => confirmAge(first), ...expired);
  });

  it("cannot be used again once the account is open", async () => {
    await googleSignIn();
    const copy = cookieJar.get(PENDING)!.value;
    await expectOpened(await confirmAge());
    cookieJar.values.clear();
    cookieJar.set(PENDING, copy);
    await expectRefused(() => confirmAge(), 409, "GOOGLE_SIGN_IN_AGAIN");
    expect(cookieJar.get(PENDING)).toBeUndefined();
  });

  it("is removed when the person cancels", async () => {
    await createUser({ isActive: false });
    await googleSignIn();
    const before = await everything();
    const request = (site: string) =>
      new Request("http://localhost:3000/api", { method: "DELETE", headers: { "sec-fetch-site": site } });
    expect(keepCookies(await cancel(request("cross-site"))).status).toBe(403);
    expect(cookieJar.get(PENDING)?.value).toBeTruthy();
    expect(keepCookies(await cancel(request("same-origin"))).status).toBe(200);
    expect(cookieJar.get(PENDING)).toBeUndefined();
    expect(await everything()).toEqual(before);
  });
});

describe("an account that changes before the confirmation", () => {
  it.each([
    ["was activated", { isActive: true }],
    ["became an administrator", { role: "SUPER_ADMIN", isActive: true }],
    ["became an inactive administrator", { role: "SUPER_ADMIN" }],
  ] as const)("is not opened when it %s", async (_how, data) => {
    const { id } = await createUser({ isActive: false });
    await googleSignIn();
    await prisma.user.update({ where: { id }, data });
    await expectRefused(() => confirmAge(), 409, "GOOGLE_SIGN_IN_AGAIN");
  });

  it("is created when it was deleted", async () => {
    const { id } = await createUser({ isActive: false });
    await googleSignIn();
    await prisma.user.delete({ where: { id } });
    expect((await expectOpened(await confirmAge())).id).not.toBe(id);
  });

  it("is taken over when somebody registers the email meanwhile", async () => {
    await googleSignIn();
    const attacker = { email, password: PASSWORD, name: "Attacker", locale: "en", ageConfirmed: true };
    keepRegistration(await register(post(attacker)));
    const code = lastEmailedCode();
    await expectOpened(await confirmAge());
    expect((await verify(post({ email, code }))).status).toBe(401);
    expect((await login(post({ email, password: PASSWORD }))).status).toBe(401);
    expect(sendMail).toHaveBeenCalledOnce();
  });

  it("agrees with its deletion at the same time", async () => {
    for (let round = 0; round < 8; round++) {
      cookieJar.values.clear();
      const { id } = await createUser({ isActive: false });
      await googleSignIn();
      const [response] = await Promise.all([
        confirmAge(),
        prisma.user.deleteMany({ where: { id } }),
      ]);
      expect(response.status).toBe(200);
      const { users, acceptances } = await everything();
      // Either the old account was deleted after the takeover, or a new one exists.
      expect(acceptances).toMatchObject([{ userId: users[0]?.id ?? null }]);
      await prisma.policyAcceptance.deleteMany();
      await prisma.user.deleteMany();
    }
  });

  it("opens once for ten separate Google answers", async () => {
    const identity = { email, name: "Google Name" };
    const consent = { version: "1", locale: "en" } as const;
    for (const exists of [false, true]) {
      await prisma.policyAcceptance.deleteMany();
      await prisma.user.deleteMany();
      if (exists) await createUser({ isActive: false });
      const results = await Promise.all(
        Array.from({ length: 10 }, () => openGoogleAccount(identity, consent))
      );
      expect(results.filter(Boolean)).toHaveLength(1);
      const { users, acceptances } = await everything();
      expect([users.length, acceptances.length]).toEqual([1, 1]);
    }
  });
});

describe("when saving fails", () => {
  /** PostgreSQL itself refuses the change, inside the real transaction. */
  async function withBrokenTable(table: string, change: string, work: () => Promise<void>) {
    await prisma.$executeRawUnsafe(
      `CREATE FUNCTION refuse() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$ LANGUAGE plpgsql`
    );
    try {
      await prisma.$executeRawUnsafe(
        `CREATE TRIGGER refuse BEFORE ${change} ON "${table}" FOR EACH ROW EXECUTE FUNCTION refuse()`
      );
      await work();
    } finally {
      await prisma.$executeRawUnsafe(`DROP FUNCTION refuse() CASCADE`);
    }
  }

  it.each([
    ["the acceptance of a new account", false, "PolicyAcceptance", "INSERT"],
    ["the new account", false, "User", "INSERT"],
    ["the acceptance of a takeover", true, "PolicyAcceptance", "INSERT"],
    ["the takeover", true, "User", "UPDATE"],
    ["the removal of old codes", true, "EmailVerification", "DELETE"],
  ])("%s, nothing remains and a second try works", async (_what, exists, table, change) => {
    if (exists) {
      await createUser({ isActive: false });
      await createCode(email, "123456");
    }
    await googleSignIn();
    const before = await everything();
    await withBrokenTable(table, change, async () => {
      const failure = await confirmAge().catch((error: unknown) => error);
      // No response at all, so no session cookie either.
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toContain("GOOGLE_CONFIRMATION_ERROR");
      expectNoneOf((failure as Error).message, { email, name: "Google Name" });
    });
    expect(await everything()).toEqual(before);
    await expectOpened(await confirmAge());
  });
});

it("nothing about the person is logged", async () => {
  const logs = captureLogs();
  await googleSignIn();
  const cookie = cookieJar.get(PENDING)!.value;
  await confirmAge({ ageConfirmed: false });
  await confirmAge({ confirmation: "wrong" });
  await confirmAge();
  expect(logs.lines).toEqual([]);
  expectNoneOf(logs.text(), { email, cookie, name: "Google Name" });
});

describe("the confirmation page", () => {
  const open = (locale: string) => ConfirmationPage({ params: Promise.resolve({ locale }) });

  it("shows the email of the waiting sign-in", async () => {
    await googleSignIn();
    const { id } = (await readGoogleSignIn())!;
    const page = await open("en");
    expect(page).toMatchObject({ key: id, props: { id, email } });
  });

  it.each([["en", "/en/login"], ["uz", "/uz/login"], ["xx", "/uz/login"]])(
    "in %s goes to the login page without one",
    async (locale, target) => {
      const digest = await open(locale).catch(({ digest }) => digest);
      expect(digest.split(";")[2]).toBe(target);
    }
  );

  it("is open to visitors, and leads a signed-in user to the dashboard", async () => {
    const visit = async (token?: string) =>
      (
        await middleware(
          new NextRequest(`http://localhost:3000/en${CONFIRM}`, {
            headers: token ? { cookie: `token=${token}` } : {},
          })
        )
      ).headers.get("location");
    expect(await visit()).toBeNull();
    expect(await visit(await signToken({ userId: "1", role: "USER" }))).toMatch(/\/en\/dashboard$/);
  });

  it.each(Object.entries({ en, ru, uz }))("has all its texts in %s", (_locale, { Auth }) => {
    expect(Object.keys(Auth.googleConfirm)).toEqual(["title", "description", "submit", "cancel"]);
    for (const text of [
      ...Object.values(Auth.googleConfirm),
      Auth.GOOGLE_SESSION_EXPIRED,
      Auth.GOOGLE_SIGN_IN_AGAIN,
      Auth.POLICY_CHANGED,
    ]) expect(text.trim()).not.toBe("");
  });
});
