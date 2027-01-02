import type { Prisma } from "@prisma/client";
import type { NextAuthConfig } from "next-auth";
import { afterEach, describe, expect, it, vi } from "vitest";
import { POST as login } from "@/app/api/auth/login/route";
import { POST as register } from "@/app/api/auth/register/route";
import { POST as resend } from "@/app/api/auth/resend-otp/route";
import { POST as verify } from "@/app/api/auth/verify/route";
import { verifyToken } from "@/lib/jwt";
import { prisma } from "@/lib/prisma";
import {
  afterDouble,
  cookieJar,
  fetchDouble,
  runAfterResponse,
  sendMail,
} from "../support/doubles";
import {
  createCode,
  createUser,
  keepRegistration,
  lastEmailedCode,
  PASSWORD,
  post,
  sessionCookie,
  startRegistration,
} from "../support/helpers";
import { confirmAge } from "../support/google";

// Only our own callbacks are tested. Auth.js's exchange with Google is not.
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
const adminEmail = "admin@gmail.com";

function googleSignIn(profile: object = {}, user: object = {}, provider = "google") {
  return callbacks!.signIn!({
    user: { email, name: "Google Name", ...user },
    account: { provider, providerAccountId: "google-1", type: "oidc" },
    profile: { email_verified: true, ...profile },
  } as SignInParams);
}

const CONFIRM = "/register/google";

/** Signs in with Google and, if asked, confirms the age. Returns the destination. */
async function completeSignIn(...answer: Parameters<typeof googleSignIn>) {
  const destination = await googleSignIn(...answer);
  if (destination !== CONFIRM) return destination;
  expect((await confirmAge()).status).toBe(200);
  return "/dashboard";
}

const everything = async () => ({
  users: await prisma.user.findMany({ orderBy: { id: "asc" } }),
  codes: await prisma.emailVerification.findMany({ orderBy: { id: "asc" } }),
});

/** Nobody is signed in, nothing is saved and nobody is told. */
async function expectRefused(signIn: () => ReturnType<typeof googleSignIn>) {
  const before = await everything();
  expect(await signIn()).toBe(false);
  expect(await everything()).toEqual(before);
  expect(cookieJar.get("token")).toBeUndefined();
  expect(afterDouble).not.toHaveBeenCalled();
  expect(fetchDouble).not.toHaveBeenCalled();
  expect(sendMail).not.toHaveBeenCalled();
}

async function sessionUser() {
  return verifyToken(cookieJar.get("token")!.value);
}

afterEach(() => vi.unstubAllEnvs());

describe("Google sign-in", () => {
  it("creates an active account for a new email", async () => {
    expect(await completeSignIn()).toBe("/dashboard");
    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    expect(user).toMatchObject({
      name: "Google Name",
      role: "USER",
      isActive: true,
      authProvider: "GOOGLE",
      password: "",
    });
    expect(await sessionUser()).toEqual({ userId: user.id, role: "USER" });
    expect(cookieJar.values.get("token")!.options).toEqual({
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      path: "/",
    });
  });

  it("reuses the account on the next sign-in", async () => {
    await completeSignIn();
    expect(await googleSignIn()).toBe("/dashboard");
    expect(await prisma.user.count()).toBe(1);
  });

  it("signs in to an existing verified local account without changing it", async () => {
    const before = await createUser();
    await googleSignIn();
    expect(await prisma.user.findUnique({ where: { email } })).toEqual(before);
    expect(await sessionUser()).toEqual({ userId: before.id, role: "USER" });
    expect((await login(post({ email, password: PASSWORD }))).status).toBe(200);
  });

  it("signs in an administrator with a Gmail address without changing the account", async () => {
    const before = await createUser({ email: adminEmail, role: "SUPER_ADMIN" });
    expect(await googleSignIn({}, { email: adminEmail })).toBe("/admin");
    expect(await prisma.user.findMany()).toEqual([before]);
    expect(await sessionUser()).toEqual({ userId: before.id, role: "SUPER_ADMIN" });
  });

  it("never makes a Gmail user an administrator", async () => {
    await createUser({ email: adminEmail });
    expect(await googleSignIn({ role: "SUPER_ADMIN" }, { email: adminEmail, role: "SUPER_ADMIN" })).toBe("/dashboard");
    expect((await prisma.user.findFirstOrThrow()).role).toBe("USER");
    expect((await sessionUser()).role).toBe("USER");
  });

  it.each([
    "admin@zonter.test",
    "admin@googlemail.com",
    "admin@notgmail.com",
    "admin@gmail.com.evil.test",
    "admin@mail.gmail.com",
  ])("refuses an administrator with the address %s", async (address) => {
    await createUser({ email: address, role: "SUPER_ADMIN" });
    await expectRefused(() => googleSignIn({}, { email: address }));
  });

  it("refuses an inactive administrator", async () => {
    await createUser({ email: adminEmail, role: "SUPER_ADMIN", isActive: false });
    await createCode(adminEmail, "123456");
    await expectRefused(() => googleSignIn({}, { email: adminEmail }));
  });

  it("does not use Telegram", async () => {
    expect(await completeSignIn()).toBe("/dashboard");
    expect(cookieJar.get("token")).toBeDefined();
    await runAfterResponse();
    expect(fetchDouble).not.toHaveBeenCalled();
  });

  it("does not allow password login to an account created by Google", async () => {
    await completeSignIn();
    for (const password of ["", PASSWORD]) {
      expect((await login(post({ email, password }))).status).toBe(401);
    }
  });

  describe.each([
    ["false", { email_verified: false }],
    ["missing", { email_verified: undefined }],
    ["null", { email_verified: null }],
    ["the text true", { email_verified: "true" }],
    ["the number 1", { email_verified: 1 }],
    ["a list", { email_verified: [true] }],
  ])("when email_verified is %s", (_, claims) => {
    it.each<[string, Partial<Prisma.UserCreateInput> | null]>([
      ["a new visitor", null],
      ["a verified user", {}],
      ["an unverified user", { isActive: false }],
      ["an administrator", { role: "SUPER_ADMIN" }],
      ["an inactive administrator", { role: "SUPER_ADMIN", isActive: false }],
    ])("refuses %s", async (_, account) => {
      if (account) {
        await createUser({ email: adminEmail, ...account });
        await createCode(adminEmail, "123456");
      }
      await expectRefused(() => googleSignIn(claims, { email: adminEmail }));
    });
  });

  it("refuses an answer without a profile or from another provider", async () => {
    await expectRefused(() => googleSignIn({}, {}, "github"));
    await expectRefused(async () =>
      callbacks!.signIn!({ user: { email }, account: { provider: "google" } } as SignInParams)
    );
  });

  it.each([undefined, null, "", 5, "player", "a@b.test,c@d.test", "a\0@b.test"])(
    "refuses the email %j",
    (address) => expectRefused(() => googleSignIn({}, { email: address }))
  );

  it.each([undefined, null, "", "  ", 5, "a\0b"])(
    "creates the account without the unusable name %j",
    async (name) => {
      expect(await completeSignIn({}, { name })).toBe("/dashboard");
      expect((await prisma.user.findFirstOrThrow()).name).toBe("");
    }
  );

  it.each([
    ["production", true],
    [undefined, true],
    ["development", false],
  ])("with NODE_ENV %s the cookie has Secure: %s", async (environment, secure) => {
    vi.stubEnv("NODE_ENV", environment);
    await googleSignIn();
    expect(cookieJar.values.get("pending_google")!.options!.secure).toBe(secure);
    await confirmAge();
    expect(cookieJar.values.get("token")!.options!.secure).toBe(secure);
  });
});

describe("Google sign-in to an account somebody else may have registered", () => {
  const attackerPassword = "attacker-password";
  const attack = () =>
    register(
      post({ email, password: attackerPassword, name: "Attacker", locale: "en", ageConfirmed: true })
    );

  /** Only Google can open the account, and nothing from before still works. */
  async function expectOnlyGoogleWorks() {
    expect(await everything()).toMatchObject({
      users: [{ isActive: true, authProvider: "GOOGLE", role: "USER", password: "", name: "Google Name" }],
      codes: [],
    });
    // The attacker confirmed an age in English, but not for this person.
    expect(await prisma.policyAcceptance.findMany()).toMatchObject([{ locale: "RU", version: "1" }]);
    for (const password of [attackerPassword, ""]) {
      const response = await login(post({ email, password }));
      expect(response.status).toBe(401);
      expect(sessionCookie(response)).toBeUndefined();
    }
  }

  it("removes the password, the name, the codes and the pending registration", async () => {
    keepRegistration(await attack());
    const code = lastEmailedCode();
    const { id } = await prisma.user.findFirstOrThrow();

    expect(await completeSignIn()).toBe("/dashboard");
    expect(await sessionUser()).toEqual({ userId: id, role: "USER" });
    await expectOnlyGoogleWorks();

    // The attacker's browser still has its registration cookie.
    for (const response of [
      await verify(post({ email, code })),
      await resend(post({ email })),
    ]) {
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "REGISTRATION_SESSION_EXPIRED" });
      expect(sessionCookie(response)).toBeUndefined();
    }
    expect(await (await attack()).json()).toEqual({ error: "USER_EXISTS" });
    expect(sendMail).toHaveBeenCalledOnce();
  });

  it("leaves the codes of other people alone", async () => {
    await createUser({ isActive: false });
    await createUser({ email: "other@zonter.test", isActive: false });
    await createCode(email, "123456");
    const other = await createCode("other@zonter.test", "123456");
    await completeSignIn();
    expect(await prisma.emailVerification.findMany()).toEqual([other]);
  });

  it("keeps the name when Google sends no usable one", async () => {
    await createUser({ isActive: false });
    await completeSignIn({}, { name: " " });
    expect(await prisma.user.findFirstOrThrow()).toMatchObject({
      isActive: true,
      name: "Test Player",
      password: "",
    });
  });

  it("is safe while the attacker registers again", async () => {
    for (let round = 0; round < 8; round++) {
      await prisma.emailVerification.deleteMany();
      await prisma.user.deleteMany();
      await createUser({ isActive: false });
      await prisma.policyAcceptance.deleteMany();
      expect(await googleSignIn()).toBe(CONFIRM);
      const [confirmed] = await Promise.all([confirmAge(), attack()]);
      expect(confirmed.status).toBe(200);
      await expectOnlyGoogleWorks();
    }
  });

  it("agrees with a code that is entered at the same time", async () => {
    for (let round = 0; round < 8; round++) {
      await prisma.emailVerification.deleteMany();
      await prisma.user.deleteMany();
      await startRegistration(await createUser({ isActive: false }));
      await createCode(email, "123456");
      await prisma.policyAcceptance.deleteMany();
      expect(await googleSignIn()).toBe(CONFIRM);
      const [confirmed, verified] = await Promise.all([
        confirmAge(),
        verify(post({ email, code: "123456" })),
      ]);
      // Whoever came first decided which kind of account it is.
      const byCode = verified.status === 200;
      expect(byCode || verified.status === 401).toBe(true);
      const { users, codes } = await everything();
      expect(codes).toEqual([]);
      expect(users).toMatchObject([
        { isActive: true, authProvider: byCode ? "LOCAL" : "GOOGLE" },
      ]);
      expect(users[0].password === "").toBe(!byCode);
      expect(confirmed.status).toBe(byCode ? 409 : 200);
      expect(await prisma.policyAcceptance.findMany()).toMatchObject([
        { userId: users[0].id, locale: byCode ? "EN" : "RU" },
      ]);
      expect(await googleSignIn()).toBe("/dashboard");
    }
  });
});

describe("first Google sign-ins at the same time", () => {
  /** Holds a new, unsaved account until the confirmation waits for it. */
  async function confirmWhileCreating(data: Partial<Prisma.UserCreateInput>) {
    expect(await googleSignIn()).toBe(CONFIRM);
    const { pending } = await prisma.$transaction(async (tx) => {
      await tx.user.create({ data: { email, name: "First", password: "", ...data } });
      const pending = confirmAge();
      for (let i = 0; ; i++) {
        const [{ waiting }] = await prisma.$queryRaw<[{ waiting: number }]>`
          SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`;
        if (waiting === 1) return { pending };
        if (i === 200) throw new Error("The confirmation did not wait.");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }, { timeout: 10_000 });
    return pending;
  }

  it("uses the account that another sign-in has just created", async () => {
    const late = await confirmWhileCreating({ isActive: true, authProvider: "GOOGLE" });
    // It is active now, so only Google's own answer opens it.
    expect(late.status).toBe(409);
    expect(await googleSignIn()).toBe("/dashboard");
    const [user, ...others] = await prisma.user.findMany();
    expect(others).toEqual([]);
    expect(user).toMatchObject({ name: "First", role: "USER", isActive: true });
    expect(await sessionUser()).toEqual({ userId: user.id, role: "USER" });
  });

  it("cleans an account that somebody has just registered", async () => {
    const confirmed = await confirmWhileCreating({ password: "attacker-hash", isActive: false });
    expect(confirmed.status).toBe(200);
    expect(await prisma.user.findMany()).toMatchObject([
      { isActive: true, authProvider: "GOOGLE", password: "", name: "Google Name" },
    ]);
  });

  it("create one account with one acceptance", async () => {
    for (let round = 0; round < 5; round++) {
      await prisma.policyAcceptance.deleteMany();
      await prisma.user.deleteMany();
      const destinations = await Promise.all(Array.from({ length: 10 }, () => googleSignIn()));
      expect(destinations).toEqual(Array(10).fill(CONFIRM));
      const results = await Promise.all(Array.from({ length: 10 }, () => confirmAge()));
      expect(results.map(({ status }) => status).sort()).toEqual([200, ...Array(9).fill(409)]);
      expect(await prisma.user.count()).toBe(1);
      expect(await prisma.policyAcceptance.count()).toBe(1);
      expect(await googleSignIn()).toBe("/dashboard");
    }
  });
});

describe("the language after Google sign-in", () => {
  const remember = (address: string, name = "authjs.callback-url") =>
    cookieJar.set(name, address);
  const origin = "https://zonter.test";

  it.each([
    [`${origin}/login`, ""],
    [`${origin}/uz/login`, ""],
    [`${origin}/en/login`, "/en"],
    [`${origin}/ru/register?step=verify`, "/ru"],
    ["/en", "/en"],
    // Anything else is Uzbek, the default language.
    [`${origin}/de/login`, ""],
    [`${origin}/EN/login`, ""],
    [`${origin}/login?locale=ru#/en`, ""],
    [`${origin}//evil.test/en`, ""],
    [`${origin}/toString/login`, ""],
    ["http://[", ""],
    ["", ""],
  ])("from %j has the prefix %j", async (address, prefix) => {
    remember(address);
    expect(await googleSignIn()).toBe(`${prefix}${CONFIRM}`);
    await createUser();
    expect(await googleSignIn()).toBe(`${prefix}/dashboard`);
    await createUser({ email: adminEmail, role: "SUPER_ADMIN" });
    expect(await googleSignIn({}, { email: adminEmail })).toBe(`${prefix}/admin`);
  });

  it("is read from the secure cookie over HTTPS", async () => {
    remember(`${origin}/ru/login`, "__Secure-authjs.callback-url");
    remember(`${origin}/en/login`);
    expect(await googleSignIn()).toBe(`/ru${CONFIRM}`);
  });
});

describe("redirects after sign-in", () => {
  const baseUrl = "https://zonter.test";
  const redirect = async (url: string) => callbacks!.redirect!({ url, baseUrl });

  it.each([
    ["/admin", "/admin"],
    ["/ru/dashboard", "/ru/dashboard"],
    ["/en/login?step=verify#top", "/en/login?step=verify#top"],
    [`${baseUrl}/en`, "/en"],
    [`${baseUrl}:443/en`, "/en"],
    [baseUrl, "/"],
  ])("allows %s", async (url, path) => {
    expect(await redirect(url)).toBe(baseUrl + path);
  });

  it.each([
    "https://evil.test",
    "https://zonter.test.evil.test",
    "https://zonter.test.evil.test/login",
    "https://zonter.testevil.test",
    "https://zonter.test@evil.test",
    "https://zonter.test:secret@evil.test",
    "https://user@zonter.test/en",
    "https://user:secret@zonter.test/en",
    "https://zonter.test:444/en",
    "http://zonter.test/en",
    "https://sub.zonter.test",
    "//evil.test",
    "///evil.test",
    "/\\evil.test",
    "\\\\evil.test",
    "/\t/evil.test",
    "/en/..//evil.test",
    "https://zonter.test//evil.test",
    "https://zonter.test/\\evil.test",
    "https://zonter.test\\@evil.test",
    "javascript:alert(1)",
    "data:text/html,hello",
    "blob:https://zonter.test/id",
    "https://",
    "http://[",
    "dashboard",
    "",
  ])("replaces %j", async (url) => {
    expect(await redirect(url)).toBe(`${baseUrl}/dashboard`);
  });
});
