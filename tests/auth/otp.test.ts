import { createHash, createHmac } from "node:crypto";
import bcrypt from "bcryptjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { POST as login } from "@/app/api/auth/login/route";
import { POST as otpExpiry } from "@/app/api/auth/otp-expiry/route";
import { POST as register } from "@/app/api/auth/register/route";
import { POST as resend } from "@/app/api/auth/resend-otp/route";
import { POST as verify } from "@/app/api/auth/verify/route";
import { hashCode } from "@/lib/email-verification";
import { verifyToken } from "@/lib/jwt";
import { deriveKey } from "@/lib/pending-registration";
import { prisma } from "@/lib/prisma";
import en from "@/messages/en.json";
import ru from "@/messages/ru.json";
import uz from "@/messages/uz.json";
import {
  fetchDouble,
  runAfterResponse,
  sendMail,
} from "../support/doubles";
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

const email = "player@zonter.test";
const code = "123456";
const past = () => new Date(Date.now() - 1000);
const future = () => new Date(Date.now() + 600_000);

afterEach(() => vi.unstubAllEnvs());

describe("email verification", () => {
  it("completes registration: activates, signs in and uses up the code", async () => {
    keepRegistration(
      await register(post({ email, password: PASSWORD, name: "Newcomer", locale: "en", ageConfirmed: true }))
    );
    const response = await verify(post({ email, code: lastEmailedCode() }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true });
    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    expect(user.isActive).toBe(true);
    const cookie = sessionCookie(response);
    expect(cookie).toMatchObject({
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      path: "/",
    });
    expect(await verifyToken(cookie!.value)).toEqual({
      userId: user.id,
      role: "USER",
    });
    expect(await prisma.emailVerification.count()).toBe(0);
    await runAfterResponse();
    expect(fetchDouble).not.toHaveBeenCalled();

    const loginResponse = await login(post({ email, password: PASSWORD }));
    expect(loginResponse.status).toBe(200);
  });

  it("rejects a wrong code and counts the attempt", async () => {
    await startRegistration(await createUser({ isActive: false }));
    await createCode(email, code);
    const response = await verify(post({ email, code: WRONG_CODE }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "INVALID_CODE" });
    expect(sessionCookie(response)).toBeUndefined();
    expect((await prisma.emailVerification.findFirstOrThrow()).attempts).toBe(1);
    expect((await prisma.user.findFirstOrThrow()).isActive).toBe(false);
  });

  it("blocks for 10 minutes after the fifth wrong code, sent one at a time", async () => {
    await startRegistration(await createUser({ isActive: false }));
    await createCode(email, code);
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      statuses.push((await verify(post({ email, code: WRONG_CODE }))).status);
    }
    expect(statuses).toEqual([400, 400, 400, 400, 429]);

    const { blockedUntil } = await prisma.emailVerification.findFirstOrThrow();
    expect(blockedUntil!.getTime()).toBeGreaterThan(Date.now() + 590_000);

    const correct = await verify(post({ email, code }));
    expect(correct.status).toBe(429);
    expect(sessionCookie(correct)).toBeUndefined();
  });

  it("rejects an expired code", async () => {
    await startRegistration(await createUser({ isActive: false }));
    await createCode(email, code, { expiresAt: past() });
    const response = await verify(post({ email, code }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "CODE_EXPIRED" });
  });

  // The page must not start over here: the registration is still valid.
  it("reports a missing code differently from an expired registration", async () => {
    await startRegistration(await createUser({ isActive: false }));
    for (const route of [verify, otpExpiry]) {
      const response = await route(post({ email, code }));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "NO_VERIFICATION_FOUND" });
    }
    expect((await resend(post({ email }))).status).toBe(200);
    expect((await verify(post({ email, code: lastEmailedCode() }))).status).toBe(200);
  });

  it("accepts only the newest code", async () => {
    await startRegistration(await createUser({ isActive: false }));
    await createCode(email, code, {
      createdAt: new Date(Date.now() - 61_000),
      expiresAt: future(),
    });
    expect((await resend(post({ email }))).status).toBe(200);
    expect((await verify(post({ email, code }))).status).toBe(400);
    expect((await verify(post({ email, code: lastEmailedCode() }))).status).toBe(200);
  });
});

// Both saving orders, so the result cannot depend on how rows are stored.
describe.each([[["a", "b"]], [["b", "a"]]])(
  "codes from the same millisecond, saved in the order %j",
  (ids) => {
    const saveBoth = async (b: object) => {
      await startRegistration(await createUser({ isActive: false }));
      const createdAt = new Date();
      for (const id of ids) {
        await createCode(email, id === "b" ? code : "654321", {
          id,
          createdAt,
          ...(id === "b" && b),
        });
      }
    };

    it("checks and shows the one with the highest id", async () => {
      const expiresAt = new Date(Date.now() + 30_000);
      await saveBoth({ expiresAt });
      expect(await (await otpExpiry(post({ email }))).json()).toMatchObject({
        expiresAt: expiresAt.toISOString(),
      });
      expect((await verify(post({ email, code: "654321" }))).status).toBe(400);
      expect((await verify(post({ email, code }))).status).toBe(200);
    });

    it("applies its block to resending", async () => {
      await saveBoth({ attempts: 5, blockedUntil: new Date(Date.now() + 600_000) });
      await passTime();
      const response = await resend(post({ email }));
      expect(response.status).toBe(429);
      expect(await response.json()).toEqual({ error: "TOO_MANY_ATTEMPTS" });
    });
  }
);

// The registration cookie always fits here, so only the saved digest can refuse.
describe("a saved code", () => {
  async function expectWrong() {
    const response = await verify(post({ email, code }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "INVALID_CODE" });
    expect(sessionCookie(response)).toBeUndefined();
    expect((await prisma.user.findFirstOrThrow()).isActive).toBe(false);
  }

  it("belongs to one account id", async () => {
    const { id, ...data } = await createUser({ isActive: false });
    await createCode(email, code);
    await prisma.user.delete({ where: { id } });
    // The same email and password hash, so only the id differs.
    const recreated = await prisma.user.create({ data });
    expect(recreated.id).not.toBe(id);
    await startRegistration(recreated);
    await expectWrong();
  });

  it("belongs to one password hash", async () => {
    const { id } = await createUser({ isActive: false });
    await createCode(email, code);
    const password = await bcrypt.hash("another-password", 4);
    await startRegistration(await prisma.user.update({ where: { id }, data: { password } }));
    await expectWrong();
  });

  it("cannot be checked without the server's secret", async () => {
    const user = await createUser({ isActive: false });
    vi.stubEnv("JWT_SECRET", "another-secret");
    await createCode(email, code);
    vi.unstubAllEnvs();
    await startRegistration(user);
    await expectWrong();

    // What somebody could try with a copy of the database and this source code.
    const text = JSON.stringify([user.id, user.email, user.password, code]);
    const purpose = "email-verification-code";
    const guesses = ["", purpose, `zonter:${purpose}`].map((key) =>
      createHmac("sha256", key).update(text).digest("hex")
    );
    const plain = [code, text].map((value) => createHash("sha256").update(value).digest("hex"));
    expect([...guesses, ...plain]).not.toContain(hashCode(user, code));

    vi.stubEnv("JWT_SECRET", "");
    expect(() => hashCode(user, code)).toThrow("JWT_SECRET_MISSING");
  });

  it("is never sent out, and neither is its key", async () => {
    const body = { email, password: PASSWORD, name: "Newcomer", locale: "en", ageConfirmed: true };
    const responses: Response[] = [keepRegistration(await register(post(body)))];
    await passTime();
    responses.push(await resend(post({ email })), await otpExpiry(post({ email })));
    responses.push(await login(post(body)), await verify(post({ email, code: WRONG_CODE })));
    const records = await prisma.emailVerification.findMany();
    expect(records).toHaveLength(2);
    const key = deriveKey("email-verification-code");
    const secrets = [
      process.env.JWT_SECRET!,
      ...(["hex", "base64", "base64url"] as const).map((encoding) => key.toString(encoding)),
      ...records.map((record) => record.codeHash),
    ];
    const sent = JSON.stringify([
      sendMail.mock.calls,
      await Promise.all(responses.map(async (r) => [[...r.headers], await r.text()])),
    ]);
    for (const secret of secrets) expect(sent.includes(secret)).toBe(false);
  });
});

describe("resending and reading the timer", () => {
  it("emails a new code", async () => {
    await startRegistration(await createUser({ isActive: false }));
    const response = await resend(post({ email }));
    expect(await response.json()).toMatchObject({ success: true, toast: "new_otp" });
    expect(sendMail).toHaveBeenCalledOnce();
  });

  it("returns the expiry and block times", async () => {
    await startRegistration(await createUser({ isActive: false }));
    const record = await createCode(email, code, { blockedUntil: future() });
    const response = await otpExpiry(post({ email }));
    expect(await response.json()).toEqual({
      expiresAt: record.expiresAt.toISOString(),
      blockedUntil: record.blockedUntil!.toISOString(),
      ageConfirmationRequired: false,
    });
  });
});

describe("protection against misuse", () => {
  // Even a browser that registered before the account became active, or before
  // it became an administrator, gets nothing.
  it.each([
    ["an active user", { isActive: true }],
    ["an active administrator", { isActive: true, role: "SUPER_ADMIN" }],
    ["an inactive administrator", { isActive: false, role: "SUPER_ADMIN" }],
  ] as const)("never emails a code to %s or signs in as them", async (_, data) => {
    const before = await createUser(data);
    const known = await createCode(email, code);

    for (const registered of [false, true]) {
      if (registered) await startRegistration(before);
      for (const request of [
        () => resend(post({ email })),
        () => otpExpiry(post({ email })),
        () => verify(post({ email, code })),
      ]) {
        const response = await request();
        expect(response.status).toBe(401);
        expect(await response.json()).toEqual({ error: "REGISTRATION_SESSION_EXPIRED" });
        expect(sessionCookie(response)).toBeUndefined();
      }
    }
    expect(sendMail).not.toHaveBeenCalled();
    expect(await prisma.user.findUnique({ where: { email } })).toEqual(before);
    expect(await prisma.emailVerification.findMany()).toEqual([known]);
  });

  it("resending does not remove an active block", async () => {
    await startRegistration(await createUser({ isActive: false }));
    await createCode(email, code, {
      attempts: 5,
      blockedUntil: future(),
      createdAt: new Date(Date.now() - 61_000),
    });
    const response = await resend(post({ email }));
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: "TOO_MANY_ATTEMPTS" });
    expect((await verify(post({ email, code }))).status).toBe(429);
    expect(sendMail).not.toHaveBeenCalled();
  });

  it("resending does not give new guesses", async () => {
    await startRegistration(await createUser({ isActive: false }));
    await createCode(email, code);
    for (let i = 0; i < 4; i++) await verify(post({ email, code: WRONG_CODE }));
    await passTime();
    expect((await resend(post({ email }))).status).toBe(200);
    expect((await verify(post({ email, code: WRONG_CODE }))).status).toBe(429);
    expect((await verify(post({ email, code: lastEmailedCode() }))).status).toBe(429);
  });

  it("logging in or registering again does not give new guesses either", async () => {
    const body = { email, password: PASSWORD, name: "Same", locale: "en", ageConfirmed: true };
    await startRegistration(await createUser({ isActive: false }));
    await createCode(email, code, { attempts: 4 });
    await passTime();
    expect((await login(post(body))).status).toBe(403);
    await passTime();
    expect((await register(post(body))).status).toBe(200);
    expect(sendMail).toHaveBeenCalledTimes(2);
    expect((await verify(post({ email, code: WRONG_CODE }))).status).toBe(429);
    await passTime();
    for (const route of [login, register]) {
      const response = await route(post(body));
      expect(response.status).toBe(429);
      expect(await response.json()).toEqual({ error: "TOO_MANY_ATTEMPTS" });
    }
    expect(sendMail).toHaveBeenCalledTimes(2);
  });

  it("gives five new guesses once the block is over", async () => {
    await startRegistration(await createUser({ isActive: false }));
    await createCode(email, code);
    for (let i = 0; i < 5; i++) await verify(post({ email, code: WRONG_CODE }));
    await passTime(601_000);
    await resend(post({ email }));
    expect((await verify(post({ email, code: WRONG_CODE }))).status).toBe(400);
    expect((await verify(post({ email, code: lastEmailedCode() }))).status).toBe(200);
  });

  it("allows one code per minute", async () => {
    await startRegistration(await createUser({ isActive: false }));
    expect((await resend(post({ email }))).status).toBe(200);
    await passTime(55_000);
    const early = await resend(post({ email }));
    expect(early.status).toBe(429);
    expect(await early.json()).toEqual({ error: "existing_otp" });
    // The page then asks for the time this code has left.
    const { expiresAt } = await (await otpExpiry(post({ email }))).json();
    expect(Date.parse(expiresAt)).toBeGreaterThan(Date.now());
    expect(Date.parse(expiresAt)).toBeLessThanOrEqual(Date.now() + 5_000);
    await passTime(6_000);
    expect((await resend(post({ email }))).status).toBe(200);
    expect(sendMail).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["five codes an hour", 5, 61_000, 3_600_000, "CODE_LIMIT_HOUR"],
    ["ten codes a day", 10, 3_601_000, 86_400_000, "CODE_LIMIT_DAY"],
  ])("allows %s", async (_, limit, interval, period, error) => {
    await startRegistration(await createUser({ isActive: false }));
    for (let i = 0; i < limit; i++) {
      expect((await resend(post({ email }))).status).toBe(200);
      await passTime(interval);
    }
    const body = { email, password: PASSWORD, name: "Same", locale: "en", ageConfirmed: true };
    for (const route of [resend, login, register]) {
      const response = await route(post(body));
      expect(response.status).toBe(429);
      expect(await response.json()).toEqual({ error });
    }
    expect(sendMail).toHaveBeenCalledTimes(limit);

    // The message must state this limit, not the ten minutes of a block.
    for (const { Auth } of [en, ru, uz]) {
      const message = (Auth as Record<string, unknown>)[error];
      expect(message).toMatch(new RegExp(`\\b${limit}\\b`));
      expect(message).not.toBe(Auth.TOO_MANY_ATTEMPTS);
    }

    await passTime(period);
    expect((await resend(post({ email }))).status).toBe(200);
  });

  it("does nothing for a browser that did not register", async () => {
    await createUser({ isActive: false });
    await createCode(email, code);
    for (const target of [email, "stranger@zonter.test"]) {
      for (const response of [
        await resend(post({ email: target })),
        await otpExpiry(post({ email: target })),
        await verify(post({ email: target, code })),
      ]) {
        expect(response.status).toBe(401);
        expect(await response.json()).toEqual({ error: "REGISTRATION_SESSION_EXPIRED" });
        expect(sessionCookie(response)).toBeUndefined();
      }
    }
    expect(sendMail).not.toHaveBeenCalled();
    expect((await prisma.emailVerification.findFirstOrThrow()).attempts).toBe(0);
  });

  it.each([undefined, null, {}, { contains: "@" }, ["player@zonter.test"]])(
    "does not touch any code when the email is %j",
    async (value) => {
      await startRegistration(await createUser({ isActive: false }));
      await createCode(email, code);
      for (const route of [verify, resend, otpExpiry]) {
        const response = await route(post({ email: value, code: WRONG_CODE }));
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: "INVALID_REQUEST" });
      }
      expect((await prisma.emailVerification.findFirstOrThrow()).attempts).toBe(0);
      expect(sendMail).not.toHaveBeenCalled();
    }
  );

  it.each(["not json", "", "null", "[]", '"text"'])(
    "refuses the body %j",
    async (value) => {
      await startRegistration(await createUser({ isActive: false }));
      await createCode(email, code);
      for (const route of [verify, resend, otpExpiry]) {
        const response = await route(post(value));
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: "INVALID_REQUEST" });
      }
      expect((await prisma.emailVerification.findFirstOrThrow()).attempts).toBe(0);
    }
  );

  it.each([undefined, null, 123456, ["123456"], { length: 6 }])(
    "refuses the code %j",
    async (value) => {
      await startRegistration(await createUser({ isActive: false }));
      await createCode(email, code);
      const response = await verify(post({ email, code: value }));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "INVALID_REQUEST" });
      expect((await prisma.emailVerification.findFirstOrThrow()).attempts).toBe(0);
      expect(sessionCookie(response)).toBeUndefined();
    }
  );

  it("a used code does not work again, and neither does an older one", async () => {
    await startRegistration(await createUser({ isActive: false }));
    await createCode(email, "654321", { createdAt: past(), expiresAt: future() });
    await createCode(email, code);
    expect((await verify(post({ email, code }))).status).toBe(200);
    expect(await prisma.emailVerification.count()).toBe(0);
    for (const old of [code, "654321"]) {
      const response = await verify(post({ email, code: old }));
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "REGISTRATION_SESSION_EXPIRED" });
      expect(sessionCookie(response)).toBeUndefined();
    }
  });

  it("a code from another account does not work", async () => {
    const other = await createUser({ email: "other@zonter.test", isActive: false });
    await createCode(other.email, code);
    const user = await createUser({ isActive: false });
    await createCode(email, "654321");
    await startRegistration(user);
    expect((await verify(post({ email, code }))).status).toBe(400);
    expect((await verify(post({ email: other.email, code }))).status).toBe(401);
    expect(await prisma.user.count({ where: { isActive: true } })).toBe(0);
  });

  it("does not use Math.random for codes", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    await startRegistration(await createUser({ isActive: false }));
    const codes = new Set<string>();
    for (let i = 0; i < 4; i++) {
      await resend(post({ email }));
      codes.add(lastEmailedCode());
      await passTime();
    }
    vi.restoreAllMocks();
    expect(codes.size).toBeGreaterThan(1);
  });

  it("no code can activate an attacker's password in the owner's browser", async () => {
    const owner = { email, password: PASSWORD, name: "Owner", locale: "en", ageConfirmed: true };
    keepRegistration(await register(post(owner)));
    const ownersCode = lastEmailedCode();
    await passTime();
    const attack = await register(post({ ...owner, password: "attacker-password" }));
    expect(attack.status).toBe(200);

    // The owner receives both emails and tries both codes.
    for (const attempt of [ownersCode, lastEmailedCode()]) {
      const response = await verify(post({ email, code: attempt }));
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "REGISTRATION_SESSION_EXPIRED" });
      expect(sessionCookie(response)).toBeUndefined();
    }
    expect((await prisma.user.findFirstOrThrow()).isActive).toBe(false);

    // Registering again gives the account back to the owner.
    await passTime();
    keepRegistration(await register(post(owner)));
    expect((await verify(post({ email, code: lastEmailedCode() }))).status).toBe(200);
    const { password } = await prisma.user.findFirstOrThrow();
    expect(await bcrypt.compare(PASSWORD, password)).toBe(true);
    const attacker = await login(post({ email, password: "attacker-password" }));
    expect(attacker.status).toBe(401);
  });

  it("activates, signs in and uses up the code without Telegram", async () => {
    const user = await createUser({ isActive: false });
    await startRegistration(user);
    await createCode(email, code);
    const response = await verify(post({ email, code }));
    await runAfterResponse();
    expect(fetchDouble).not.toHaveBeenCalled();
    expect(response.status).toBe(200);
    expect(await verifyToken(sessionCookie(response)!.value)).toEqual({
      userId: user.id,
      role: "USER",
    });
    expect((await prisma.user.findFirstOrThrow()).isActive).toBe(true);
    expect(await prisma.emailVerification.count()).toBe(0);
  });

  it("KNOWN ISSUE I18N-04: resent emails are always in Uzbek", async () => {
    await startRegistration(await createUser({ isActive: false }));
    await resend(post({ email, locale: "en" }));
    await register(
      post({ email: "uz@zonter.test", password: PASSWORD, name: "Uzbek", locale: "uz", ageConfirmed: true })
    );
    const [resent, uzbek] = sendMail.mock.calls.map(([mail]) => mail.subject);
    expect(resent).toBe(uzbek);
  });
});
