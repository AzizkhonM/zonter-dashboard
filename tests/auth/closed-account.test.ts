import type { Prisma } from "@prisma/client";
import type { NextAuthConfig } from "next-auth";
import { beforeEach, describe, expect, it, vi } from "vitest";

const captured = vi.hoisted(() => ({ config: undefined as unknown }));
vi.mock("next-auth", () => ({
  default: (config: unknown) => {
    captured.config = config;
    return {};
  },
}));
vi.mock("next-auth/providers/google", () => ({ default: () => ({}) }));
await import("@/auth");

import { POST as login } from "@/app/api/auth/login/route";
import { GET as me } from "@/app/api/auth/me/route";
import { POST as otpExpiry } from "@/app/api/auth/otp-expiry/route";
import { POST as register } from "@/app/api/auth/register/route";
import { POST as resend } from "@/app/api/auth/resend-otp/route";
import { POST as verify } from "@/app/api/auth/verify/route";
import { signToken } from "@/lib/jwt";
import { rememberGoogleSignIn } from "@/lib/pending-google";
import { prisma } from "@/lib/prisma";
import type { CookieWriter } from "@/lib/session-cookie";
import en from "@/messages/en.json";
import ru from "@/messages/ru.json";
import uz from "@/messages/uz.json";
import { cookieJar, sendMail } from "../support/doubles";
import { confirmAge } from "../support/google";
import {
  createCode,
  createUser,
  passTime,
  PASSWORD,
  post,
  startRegistration,
  WRONG_CODE,
} from "../support/helpers";

/**
 * A closed account was open once, so it has a policy acceptance, and is inactive
 * now. The app cannot close accounts yet: somebody did it in the database.
 */
const { callbacks } = captured.config as NextAuthConfig;
type SignInParams = Parameters<NonNullable<NonNullable<typeof callbacks>["signIn"]>>[0];

const email = "player@zonter.test";
const code = "123456";
const registration = { email, password: PASSWORD, name: "New Owner", locale: "en", ageConfirmed: true };
const acceptance = {
  type: "AGE_18_PLUS",
  version: "1",
  locale: "RU",
  acceptedAt: new Date("2026-12-31T10:00:00Z"),
} satisfies Partial<Prisma.PolicyAcceptanceUncheckedCreateInput>;

const googleSignIn = () =>
  callbacks!.signIn!({
    user: { email, name: "New Owner" },
    account: { provider: "google", providerAccountId: "google-1", type: "oidc" },
    profile: { email_verified: true },
  } as SignInParams);

let userId: string;
let oldSession: string;

/** An unfinished registration in this browser, with an organization and a code. */
beforeEach(async () => {
  await prisma.organization.deleteMany();
  const user = await createUser({
    isActive: false,
    organizationMembers: {
      create: { role: "OWNER", organization: { create: { name: "Club", slug: "club", type: "COMMUNITY" } } },
    },
  });
  userId = user.id;
  await createCode(email, code);
  await startRegistration(user);
  await rememberGoogleSignIn(cookieJar as unknown as CookieWriter, { email, name: "New Owner" });
  oldSession = await signToken({ userId, role: "USER" });
  return async () => {
    await prisma.organization.deleteMany();
  };
});

const close = (data: object = {}) =>
  prisma.policyAcceptance.create({ data: { userId, ...acceptance, ...data } });

const everything = async () => ({
  users: await prisma.user.findMany({ include: { organizationMembers: true } }),
  codes: await prisma.emailVerification.findMany({ orderBy: { id: "asc" } }),
  acceptances: await prisma.policyAcceptance.findMany(),
});

const confirmed = { ageConfirmed: true, locale: "en" };
const expired = [401, "REGISTRATION_SESSION_EXPIRED"] as const;

/** Every way to continue an unfinished registration, and its refusal. */
const requests: [string, () => Promise<Response>, number, string][] = [
  ["registering with the same password", () => register(post(registration)), 400, "USER_EXISTS"],
  [
    "registering with another password",
    () => register(post({ ...registration, password: "another-password" })),
    400,
    "USER_EXISTS",
  ],
  ["logging in", () => login(post({ email, password: PASSWORD })), 403, "ACCOUNT_INACTIVE"],
  ["asking for a new code", () => resend(post({ email })), ...expired],
  ["loading the code page", () => otpExpiry(post({ email })), ...expired],
  ["entering the right code", () => verify(post({ email, code })), ...expired],
  ["confirming the age with the code", () => verify(post({ email, code, ...confirmed })), ...expired],
  ["entering a wrong code", () => verify(post({ email, code: WRONG_CODE })), ...expired],
  ["confirming a waiting Google sign-in", () => confirmAge(), 409, "GOOGLE_SIGN_IN_AGAIN"],
];

/** Without the rule, these requests could then send a new code. */
const allowNewCode = async (how: string) => {
  if (/registering|logging|asking/.test(how)) await passTime();
};

/** Refused, with no email, session or pending registration, and nothing changed. */
async function expectRefused(request: () => Promise<Response>, status: number, error: string) {
  const before = await everything();
  const response = await request();
  expect([response.status, await response.json()]).toEqual([status, { error }]);
  // At most the used-up Google cookie is removed. No cookie gets a value.
  expect(response.headers.getSetCookie().join()).not.toMatch(/(token|pending_\w+)=[^;]/);
  expect(await everything()).toEqual(before);
  expect(sendMail).not.toHaveBeenCalled();
}

async function expectOldSessionRefused() {
  cookieJar.set("token", oldSession);
  const response = await me();
  expect([response.status, (await response.json()).user]).toEqual([403, null]);
}

describe("a closed account", () => {
  it.each(requests)("is not reopened by %s", async (_how, request, status, error) => {
    const earlier = await close();
    await allowNewCode(_how);
    await expectRefused(request, status, error);
    expect(await prisma.policyAcceptance.findMany()).toEqual([{ ...earlier, ...acceptance }]);
    expect(await prisma.user.findFirst()).toMatchObject({ id: userId, isActive: false, name: "Test Player" });
    await expectOldSessionRefused();
  });

  it("is not reopened by signing in with Google", async () => {
    await close();
    cookieJar.values.clear();
    const before = await everything();
    expect(await googleSignIn()).toBe(false);
    expect([...cookieJar.values.keys()]).toEqual([]);
    expect(await everything()).toEqual(before);
    await expectOldSessionRefused();
  });

  it.each([
    ["an older version", { version: "0" }],
    ["the terms", { type: "TERMS_OF_SERVICE" }],
    ["the privacy policy", { type: "PRIVACY_POLICY" }],
  ])("is recognized by an acceptance of %s", async (_what, data) => {
    await close(data);
    await expectRefused(() => verify(post({ email, code })), ...expired);
    expect(await googleSignIn()).toBe(false);
  });

  it("does not say that it is closed without the right password", async () => {
    await close();
    await expectRefused(() => login(post({ email, password: "wrong-password" })), 401, "INVALID_CREDENTIALS");
  });

  it("stays closed while everything is tried at the same time", async () => {
    await close();
    await passTime();
    const before = await everything();
    const responses = await Promise.all(requests.map(([, request]) => request()));
    expect(responses.every(({ status }) => status >= 400)).toBe(true);
    expect(await everything()).toEqual(before);
    expect(sendMail).not.toHaveBeenCalled();
  });

  it.each(Object.entries({ en, ru, uz }))("is explained in %s", (_locale, { Auth }) => {
    expect(Auth.ACCOUNT_INACTIVE.trim()).not.toBe("");
  });
});

describe("an account that changes between the first look and the lock", () => {
  /** Holds the account's row until the request waits for it, then changes it. */
  async function changeWhileWaiting(
    request: () => Promise<Response>,
    change: (tx: Prisma.TransactionClient) => Promise<unknown>
  ) {
    const { pending } = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
      const pending = request();
      for (let i = 0; ; i++) {
        const [{ waiting }] = await prisma.$queryRaw<[{ waiting: number }]>`
          SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`;
        if (waiting === 1) break;
        if (i === 200) throw new Error("The request did not wait.");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await change(tx);
      return { pending };
    }, { timeout: 10_000 });
    return pending;
  }

  it.each(requests)("is refused for %s once it is closed", async (_how, request, status, error) => {
    await allowNewCode(_how);
    const before = await everything();
    const response = await changeWhileWaiting(request, (tx) =>
      tx.policyAcceptance.create({ data: { userId, ...acceptance } })
    );
    expect([response.status, await response.json()]).toEqual([status, { error }]);
    expect(response.headers.getSetCookie().join()).not.toMatch(/(token|pending_\w+)=[^;]/);
    expect(await everything()).toEqual({
      ...before,
      acceptances: [expect.objectContaining({ userId, ...acceptance })],
    });
    expect(sendMail).not.toHaveBeenCalled();
    await expectOldSessionRefused();
  });

  it("continues as an ordinary registration if the record no longer belongs to it", async () => {
    const { id } = await close();
    await passTime();
    const response = await changeWhileWaiting(
      () => login(post({ email, password: PASSWORD, locale: "en" })),
      (tx) => tx.policyAcceptance.update({ where: { id }, data: { userId: null } })
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "EMAIL_NOT_VERIFIED", toast: "new_otp" });
    expect(sendMail).toHaveBeenCalledOnce();
  });

  it("is refused if it is closed after Google's answer", async () => {
    expect(await googleSignIn()).toBe("/register/google");
    await close();
    await expectRefused(() => confirmAge(), 409, "GOOGLE_SIGN_IN_AGAIN");
  });
});

describe("accounts that are not closed", () => {
  it("an unfinished registration is verified as before", async () => {
    expect((await verify(post({ email, code }))).status).toBe(200);
    expect(await prisma.policyAcceptance.findMany()).toMatchObject([{ userId, locale: "EN" }]);
  });

  it("an unfinished registration is taken over by Google as before", async () => {
    expect(await googleSignIn()).toBe("/register/google");
    expect((await confirmAge()).status).toBe(200);
    expect(await prisma.user.findFirst()).toMatchObject({ id: userId, isActive: true, name: "New Owner" });
  });

  it("registering and logging in again send a code as before", async () => {
    for (const request of [
      () => register(post({ ...registration, password: "another-password" })),
      () => login(post({ email, password: "another-password" })),
    ]) {
      await passTime();
      expect((await request()).headers.getSetCookie().join()).toMatch(/pending_registration=[^;]/);
    }
    expect(sendMail).toHaveBeenCalledTimes(2);
  });

  it("an active account with an acceptance signs in both ways", async () => {
    await close();
    await prisma.user.update({ where: { id: userId }, data: { isActive: true } });
    expect((await login(post({ email, password: PASSWORD }))).status).toBe(200);
    expect(await googleSignIn()).toBe("/dashboard");
  });

  it("the acceptance of another account does not matter", async () => {
    const other = await createUser({ email: "other@zonter.test", isActive: false });
    await close({ userId: other.id });
    expect((await verify(post({ email, code }))).status).toBe(200);
  });
});
