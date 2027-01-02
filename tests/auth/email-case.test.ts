import bcrypt from "bcryptjs";
import type { NextAuthConfig } from "next-auth";
import { SignJWT } from "jose";
import { describe, expect, it, vi } from "vitest";
import { GET as me } from "@/app/api/auth/me/route";
import { POST as login } from "@/app/api/auth/login/route";
import { POST as otpExpiry } from "@/app/api/auth/otp-expiry/route";
import { POST as register } from "@/app/api/auth/register/route";
import { POST as resend } from "@/app/api/auth/resend-otp/route";
import { POST as verify } from "@/app/api/auth/verify/route";
import { normalizeEmail } from "@/lib/account-rules";
import { signToken, verifyToken } from "@/lib/jwt";
import { readGoogleSignIn } from "@/lib/pending-google";
import { deriveKey } from "@/lib/pending-registration";
import { finishPendingRegistration, savePendingRegistration } from "@/lib/pending-storage";
import { prisma } from "@/lib/prisma";
import { cookieJar, sendMail } from "../support/doubles";
import { confirmAge } from "../support/google";
import {
  createCode,
  createUser,
  keepRegistration,
  lastEmailedCode,
  passTime,
  PASSWORD,
  post,
  sessionCookie,
  startRegistration,
  WRONG_CODE,
} from "../support/helpers";

const captured = vi.hoisted(() => ({ config: undefined as unknown }));
vi.mock("next-auth", () => ({
  default: (config: unknown) => {
    captured.config = config;
    return {};
  },
}));
vi.mock("next-auth/providers/google", () => ({ default: () => ({}) }));
await import("@/auth");

const { callbacks } = captured.config as NextAuthConfig;
type SignInParams = Parameters<NonNullable<NonNullable<typeof callbacks>["signIn"]>>[0];

const email = "player@zonter.test";
const spellings = ["Player@zonter.test", "PLAYER@ZONTER.TEST", "player@Zonter.Test", email];
const code = "123456";
const details = (address: string, password = PASSWORD) => ({
  email: address,
  password,
  name: "Player",
  locale: "en",
  ageConfirmed: true,
});

const KELVIN = "\u212A"; // Looks like K, and JavaScript would turn it into k.
const DOTTED_I = "\u0130"; // Looks like I, and JavaScript would turn it into i and a dot.

describe("normalizeEmail", () => {
  it("changes A-Z only", () => {
    expect(normalizeEmail("ABCDEFGHIJKLMNOPQRSTUVWXYZ@Zonter.TEST")).toBe(
      "abcdefghijklmnopqrstuvwxyz@zonter.test"
    );
  });

  it.each([
    `${KELVIN}ate@zonter.test`,
    `${DOTTED_I}van@zonter.test`,
    "\u00C9lan@zonter.test",
    "\u0416@zonter.test",
    " player@zonter.test ",
    "first.last+tag@gmail.com",
    "1_%{}@zonter.test",
    "",
  ])("keeps %j as it is", (address) => expect(normalizeEmail(address)).toBe(address));
});

describe("one account for every spelling", () => {
  it.each(spellings)("registers, verifies and signs in %s", async (address) => {
    keepRegistration(await register(post(details(address))));
    expect(await prisma.user.findMany()).toMatchObject([{ email, isActive: false }]);
    expect(await prisma.emailVerification.findMany()).toMatchObject([{ email }]);
    expect(sendMail.mock.lastCall![0].to).toBe(email);

    expect((await verify(post({ email: address, code: lastEmailedCode() }))).status).toBe(200);
    const { id } = await prisma.user.findFirstOrThrow();
    for (const spelling of spellings) {
      const response = await login(post({ email: spelling, password: PASSWORD }));
      expect(response.status).toBe(200);
      expect((await verifyToken(sessionCookie(response)!.value))?.userId).toBe(id);
      expect(await (await register(post(details(spelling)))).json()).toEqual({ error: "USER_EXISTS" });
    }
    expect(await prisma.user.count()).toBe(1);
    expect(sendMail).toHaveBeenCalledOnce();
  });

  it("still refuses a wrong password in every spelling", async () => {
    await createUser();
    for (const spelling of spellings) {
      const response = await login(post({ email: spelling, password: "wrong-password" }));
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "INVALID_CREDENTIALS" });
    }
  });

  it("keeps addresses apart that only look alike", async () => {
    const addresses = [
      "kate@zonter.test",
      `${KELVIN}ate@zonter.test`,
      "ivan@zonter.test",
      `${DOTTED_I}van@zonter.test`,
      "k.ate@zonter.test",
      "kate+tag@zonter.test",
    ];
    for (const address of addresses) {
      expect((await register(post(details(address)))).status).toBe(200);
      expect(sendMail.mock.lastCall![0].to).toBe(address);
    }
    const saved = await prisma.user.findMany({ select: { email: true } });
    expect(saved.map((user) => user.email).sort()).toEqual([...addresses].sort());
  });

  it("does not remove spaces", async () => {
    const response = await register(post(details(" Player@zonter.test")));
    expect(await response.json()).toEqual({ error: "INVALID_EMAIL" });
    await createUser();
    expect((await login(post({ email: `${email} `, password: PASSWORD }))).status).toBe(401);
  });
});

describe("codes", () => {
  it.each(spellings)("resends, reads the timer and verifies as %s", async (address) => {
    await startRegistration(await createUser({ isActive: false }));
    await createCode(email, code);
    await passTime();
    expect((await resend(post({ email: address }))).status).toBe(200);
    expect(sendMail.mock.lastCall![0].to).toBe(email);
    expect((await otpExpiry(post({ email: address }))).status).toBe(200);
    expect((await verify(post({ email: address, code: lastEmailedCode() }))).status).toBe(200);
    expect(await prisma.emailVerification.count()).toBe(0);
  });

  it("do not work for a similar address", async () => {
    await startRegistration(await createUser({ email: "kate@zonter.test", isActive: false }));
    await createCode("kate@zonter.test", code);
    for (const route of [resend, otpExpiry, verify]) {
      const response = await route(post({ email: `${KELVIN}ate@zonter.test`, code }));
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "REGISTRATION_SESSION_EXPIRED" });
    }
  });

  it("share one cooldown", async () => {
    await startRegistration(await createUser({ isActive: false }));
    expect((await resend(post({ email }))).status).toBe(200);
    for (const spelling of spellings) {
      const resent = await resend(post({ email: spelling }));
      expect(resent.status).toBe(429);
      expect(await resent.json()).toEqual({ error: "existing_otp" });
      for (const route of [login, register]) {
        expect(await (await route(post(details(spelling)))).json()).toMatchObject({
          toast: "existing_otp",
        });
      }
    }
    expect(sendMail).toHaveBeenCalledOnce();
    expect(await prisma.emailVerification.count()).toBe(1);
  });

  it.each([
    ["hourly", 5, 61_000, "CODE_LIMIT_HOUR"],
    ["daily", 10, 3_601_000, "CODE_LIMIT_DAY"],
  ])("share the %s limit", async (_, limit, interval, error) => {
    await startRegistration(await createUser({ isActive: false }));
    const routes = [resend, login, register];
    for (let i = 0; i < limit; i++) {
      await routes[i % 3](post(details(spellings[i % 4])));
      expect(sendMail).toHaveBeenCalledTimes(i + 1);
      await passTime(interval);
    }
    for (const spelling of spellings) {
      for (const route of routes) {
        const response = await route(post(details(spelling)));
        expect(response.status).toBe(429);
        expect(await response.json()).toEqual({ error });
      }
    }
    expect(sendMail).toHaveBeenCalledTimes(limit);
    expect(await prisma.emailVerification.count()).toBe(limit);
  });

  it("share the five guesses and the block", async () => {
    await startRegistration(await createUser({ isActive: false }));
    await createCode(email, code);
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      statuses.push((await verify(post({ email: spellings[i % 4], code: WRONG_CODE }))).status);
    }
    expect(statuses).toEqual([400, 400, 400, 400, 429]);
    await passTime();
    for (const spelling of spellings) {
      expect((await verify(post({ email: spelling, code }))).status).toBe(429);
      expect(await (await resend(post({ email: spelling }))).json()).toEqual({
        error: "TOO_MANY_ATTEMPTS",
      });
    }
    expect(sendMail).not.toHaveBeenCalled();
  });
});

describe("different spellings at the same time", () => {
  it("create one account, one code and one email", async () => {
    const responses = await Promise.all(spellings.map((spelling) => register(post(details(spelling)))));
    expect(responses.map((response) => response.status)).toEqual([200, 200, 200, 200]);
    expect(await prisma.user.findMany()).toMatchObject([{ email }]);
    expect(await prisma.emailVerification.count()).toBe(1);
    expect(sendMail).toHaveBeenCalledOnce();
    keepRegistration(responses[0]);
    expect((await verify(post({ email, code: lastEmailedCode() }))).status).toBe(200);
  });

  it("keep only the winner's password", async () => {
    const responses = await Promise.all(
      spellings.map((spelling, i) => register(post(details(spelling, `password-number-${i}`))))
    );
    const refused = responses.filter((response) => response.status !== 200);
    expect(refused).toHaveLength(3);
    for (const response of refused) {
      expect(response.status).toBe(429);
      expect(await response.json()).toEqual({ error: "existing_otp" });
    }
    expect(await prisma.user.count()).toBe(1);
    expect(sendMail).toHaveBeenCalledOnce();
  });

  it("send one code from resending, login and registration", async () => {
    await startRegistration(await createUser({ isActive: false }));
    await createCode(email, code);
    await passTime();
    await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        [resend, login, register][i % 3](post(details(spellings[i % 4])))
      )
    );
    expect(sendMail).toHaveBeenCalledOnce();
    expect(await prisma.emailVerification.count()).toBe(2);
  });

  /**
   * Starts the requests while nobody can add a user, and lets them go once all
   * of them try to. Reading stays possible, so each one has then looked for the
   * account twice, before and inside its transaction, and found nothing.
   */
  async function collide(requests: (() => Promise<Response>)[]) {
    const { pending } = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`LOCK TABLE "User" IN SHARE MODE`;
      const pending = requests.map((request) => request());
      for (let i = 0; ; i++) {
        const [{ inserting }] = await prisma.$queryRaw<[{ inserting: number }]>`
          SELECT count(*)::int AS inserting FROM pg_stat_activity
          WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0
            AND query LIKE 'INSERT INTO "public"."User"%'`;
        if (inserting === requests.length) break;
        if (i === 200) throw new Error("The requests did not all try to add the user.");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(await prisma.user.count()).toBe(0);
      return { pending };
    }, { timeout: 10_000 });
    return Promise.all(pending);
  }

  it.each([
    ["another password", "second-password", 429, { error: "existing_otp" }],
    ["the same password", "first-password", 200, { success: true, toast: "existing_otp" }],
  ])("collide while creating the account, with %s", async (_, password, status, answer) => {
    const passwords = ["first-password", password];
    const compare = vi.spyOn(bcrypt, "compare");
    const responses = await collide([
      () => register(post(details("Player@zonter.test", passwords[0]))),
      () => register(post(details("PLAYER@ZONTER.TEST", passwords[1]))),
    ]);
    // Only a request that starts again finds an account to compare with.
    expect(compare).toHaveBeenCalledOnce();
    compare.mockRestore();

    const answers = await Promise.all(responses.map((response) => response.clone().json()));
    const winner = answers.findIndex(({ toast }) => toast === "new_otp");
    expect(winner).not.toBe(-1);
    const loser = 1 - winner;
    expect(responses[winner].status).toBe(200);
    expect(responses[loser].status).toBe(status);
    expect(answers[loser]).toMatchObject(answer);
    expect(responses[loser].headers.getSetCookie()).toHaveLength(status === 200 ? 1 : 0);

    const users = await prisma.user.findMany();
    expect(users).toMatchObject([{ email, isActive: false }]);
    expect(await bcrypt.compare(passwords[winner], users[0].password)).toBe(true);
    expect(await bcrypt.compare(passwords[loser], users[0].password)).toBe(status === 200);
    expect(await prisma.emailVerification.findMany()).toMatchObject([{ email }]);
    expect(sendMail).toHaveBeenCalledOnce();

    keepRegistration(responses[winner]);
    expect((await verify(post({ email, code: lastEmailedCode() }))).status).toBe(200);
    expect((await login(post({ email, password: passwords[winner] }))).status).toBe(200);
  });
});

describe("Google", () => {
  /** Like Auth.js: the profile is Google's answer, the user is in lowercase. */
  const googleSignIn = (address: string, lowercase = address.toLowerCase()) =>
    callbacks!.signIn!({
      user: { email: lowercase, name: "Google Name" },
      account: { provider: "google", providerAccountId: "google-1", type: "oidc" },
      profile: { email_verified: true, email: address },
    } as SignInParams);

  it.each(spellings)("finds the account when it answers %s", async (address) => {
    await register(post(details("Player@Zonter.test")));
    const { id } = await prisma.user.update({ where: { email }, data: { isActive: true } });
    // Also if a later version of Auth.js stops changing the letters.
    for (const user of [address.toLowerCase(), address]) {
      cookieJar.values.clear();
      expect(await googleSignIn(address, user)).toBe("/dashboard");
      expect(await verifyToken(cookieJar.get("token")!.value)).toEqual({ userId: id, role: "USER" });
    }
    expect(await prisma.user.count()).toBe(1);
  });

  it("opens one account, which every spelling then finds", async () => {
    expect(await googleSignIn("Player@Zonter.test", "Player@Zonter.test")).toBe("/register/google");
    expect((await readGoogleSignIn())?.email).toBe(email);
    expect((await confirmAge()).status).toBe(200);
    expect(await prisma.user.findMany()).toMatchObject([{ email, authProvider: "GOOGLE" }]);
    for (const spelling of spellings) expect(await googleSignIn(spelling)).toBe("/dashboard");
    expect(await (await register(post(details("PLAYER@zonter.test")))).json()).toEqual({
      error: "USER_EXISTS",
    });
  });

  it("takes over an unfinished registration in another spelling", async () => {
    await register(post(details("PLAYER@zonter.test")));
    const { id } = await prisma.user.findFirstOrThrow();
    expect(await googleSignIn("Player@zonter.test")).toBe("/register/google");
    expect((await confirmAge()).status).toBe(200);
    expect(await prisma.user.findMany()).toMatchObject([
      { id, email, isActive: true, authProvider: "GOOGLE", password: "" },
    ]);
    expect(await prisma.emailVerification.count()).toBe(0);
  });

  it("accepts a waiting sign-in saved with capitals", async () => {
    const before = await createUser({ isActive: false });
    const token = await new SignJWT({ email: "Player@Zonter.test", name: "Google Name" })
      .setProtectedHeader({ alg: "HS256" })
      .setAudience("pending-google")
      .setJti("waiting")
      .setIssuedAt()
      .setExpirationTime("600s")
      .sign(deriveKey("pending-google"));
    cookieJar.set("pending_google", token);
    expect((await confirmAge()).status).toBe(200);
    expect(await prisma.user.findMany()).toMatchObject([{ id: before.id, email, isActive: true }]);
  });

  it("does not open the account of a similar address", async () => {
    await createUser({ email: "kate@zonter.test" });
    const confirmed = `${KELVIN}ate@zonter.test`;
    expect(confirmed.toLowerCase()).toBe("kate@zonter.test"); // What Auth.js passes on.
    expect(await googleSignIn(confirmed)).toBe(false);
    expect(cookieJar.values.size).toBe(0);
    expect(await prisma.user.count()).toBe(1);
  });

  it.each([
    ["no account exists", []],
    // The address that Auth.js passes on, and the one it looks like.
    ["similar accounts exist", ["i\u0307van@zonter.test", "ivan@zonter.test"]],
  ])("refuses a dotted capital I when %s", async (_, addresses) => {
    for (const address of addresses) await createUser({ email: address });
    const before = await prisma.user.findMany({ include: { policyAcceptances: true } });
    const confirmed = `${DOTTED_I}van@zonter.test`;
    expect(confirmed.toLowerCase()).toBe("i\u0307van@zonter.test"); // What Auth.js passes on.

    expect(await googleSignIn(confirmed)).toBe(false);
    expect(cookieJar.values.size).toBe(0); // Neither signed in nor waiting to confirm.
    expect(await prisma.user.findMany({ include: { policyAcceptances: true } })).toEqual(before);
    expect(await prisma.policyAcceptance.count()).toBe(before.length);
    expect(sendMail).not.toHaveBeenCalled();
  });

  it("keeps the rules for administrators", async () => {
    const admin = await createUser({ email: "admin@gmail.com", role: "SUPER_ADMIN" });
    await createUser({ email: "admin@zonter.test", role: "SUPER_ADMIN" });
    expect(await googleSignIn("Admin@Zonter.test")).toBe(false);
    expect(await googleSignIn("Admin@Gmail.com")).toBe("/admin");
    expect((await verifyToken(cookieJar.get("token")!.value))?.userId).toBe(admin.id);
  });
});

describe("what existed before", () => {
  it("keeps accounts, sessions and the answer about the signed-in user", async () => {
    const before = await createUser();
    cookieJar.set("token", await signToken({ userId: before.id, role: "USER" }));
    for (const spelling of spellings) {
      expect((await login(post({ email: spelling, password: PASSWORD }))).status).toBe(200);
    }
    const response = await me();
    expect(response.status).toBe(200);
    expect((await response.json()).user).toMatchObject({ id: before.id, email });
    expect(await prisma.user.findMany()).toEqual([before]);
  });

  it("finishes a registration that the browser saved with capitals", async () => {
    const user = await createUser({ isActive: false });
    await startRegistration(user);
    await createCode(email, code);
    expect((await verify(post({ email: "Player@Zonter.test", code }))).status).toBe(200);
    expect(await prisma.user.findMany()).toMatchObject([{ id: user.id, isActive: true }]);
  });
});

describe("the browser", () => {
  function storage(values: Record<string, string> = {}) {
    const saved = new Map(Object.entries(values));
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, value: string) => saved.set(key, value),
      removeItem: (key: string) => saved.delete(key),
    });
    return saved;
  }
  const save = (address: string) =>
    savePendingRegistration({ email: address, name: "Player Name", locale: "en" });

  it("remembers the email as the server does", () => {
    const saved = storage();
    save("Player@Zonter.test");
    expect(saved.get("pendingEmail")).toBe(email);
    expect(saved.get("pendingId")).toMatch(/^player@zonter\.test:/);
    expect(saved.get("pendingName")).toBe("Player Name");
  });

  it.each([
    ["in this version", () => save(email), "Player@zonter.test"],
    ["in an earlier version", () => localStorage.setItem("pendingId", "Player@zonter.test:1"), email],
  ])("forgets a finished registration that another tab saved %s", (_, saveAgain, finished) => {
    const saved = storage();
    saveAgain();
    finishPendingRegistration(finished, "older");
    expect(saved.size).toBe(0);
  });

  it("keeps the registration of another email", () => {
    const saved = storage();
    save("Other@zonter.test");
    finishPendingRegistration(email, "older");
    expect(saved.get("pendingEmail")).toBe("other@zonter.test");
  });
});
