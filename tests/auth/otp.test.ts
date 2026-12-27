import { describe, expect, it } from "vitest";
import { POST as login } from "@/app/api/auth/login/route";
import { POST as otpExpiry } from "@/app/api/auth/otp-expiry/route";
import { POST as register } from "@/app/api/auth/register/route";
import { POST as resend } from "@/app/api/auth/resend-otp/route";
import { POST as verify } from "@/app/api/auth/verify/route";
import { verifyToken } from "@/lib/jwt";
import { prisma } from "@/lib/prisma";
import {
  fetchDouble,
  runAfterResponse,
  sendMail,
  telegramIsDown,
} from "../support/doubles";
import {
  createCode,
  createUser,
  lastEmailedCode,
  PASSWORD,
  post,
  sessionCookie,
  WRONG_CODE,
} from "../support/helpers";

const email = "player@zonter.test";
const code = "123456";
const past = () => new Date(Date.now() - 1000);
const future = () => new Date(Date.now() + 600_000);

describe("email verification", () => {
  it("completes registration: activates, signs in and uses up the code", async () => {
    await register(post({ email, password: PASSWORD, name: "New", locale: "en" }));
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
    expect(fetchDouble).toHaveBeenCalledOnce();

    const loginResponse = await login(post({ email, password: PASSWORD }));
    expect(loginResponse.status).toBe(200);
  });

  it("rejects a wrong code and counts the attempt", async () => {
    await createUser({ isActive: false });
    await createCode(email, code);
    const response = await verify(post({ email, code: WRONG_CODE }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "INVALID_CODE" });
    expect(sessionCookie(response)).toBeUndefined();
    expect((await prisma.emailVerification.findFirstOrThrow()).attempts).toBe(1);
    expect((await prisma.user.findFirstOrThrow()).isActive).toBe(false);
  });

  it("blocks for 10 minutes after the fifth wrong code, sent one at a time", async () => {
    await createUser({ isActive: false });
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
    await createUser({ isActive: false });
    await createCode(email, code, { expiresAt: past() });
    const response = await verify(post({ email, code }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "CODE_EXPIRED" });
  });

  it("rejects an email that has no code", async () => {
    const response = await verify(post({ email, code }));
    expect(await response.json()).toEqual({ error: "NO_VERIFICATION_FOUND" });
  });

  it("accepts only the newest code", async () => {
    await createUser({ isActive: false });
    await createCode(email, code, { createdAt: past() });
    await resend(post({ email }));
    expect((await verify(post({ email, code }))).status).toBe(400);
    expect((await verify(post({ email, code: lastEmailedCode() }))).status).toBe(200);
  });
});

describe("resending and reading the timer", () => {
  it("emails a new code", async () => {
    await createUser({ isActive: false });
    const response = await resend(post({ email }));
    expect(await response.json()).toMatchObject({ success: true, toast: "new_otp" });
    expect(sendMail).toHaveBeenCalledOnce();
  });

  it("returns the expiry and block times", async () => {
    const record = await createCode(email, code, { blockedUntil: future() });
    const response = await otpExpiry(post({ email }));
    expect(await response.json()).toEqual({
      expiresAt: record.expiresAt.toISOString(),
      blockedUntil: record.blockedUntil!.toISOString(),
    });
  });
});

describe("known issues", () => {
  it("KNOWN ISSUE SEC-02: a code signs in as an existing administrator", async () => {
    const admin = await createUser({ role: "SUPER_ADMIN" });
    expect((await resend(post({ email }))).status).toBe(200);
    const response = await verify(post({ email, code: lastEmailedCode() }));
    expect(await verifyToken(sessionCookie(response)!.value)).toEqual({
      userId: admin.id,
      role: "SUPER_ADMIN",
    });
  });

  it("KNOWN ISSUE SEC-02: resending removes an active block", async () => {
    await createUser({ isActive: false });
    await createCode(email, code, {
      attempts: 5,
      blockedUntil: future(),
      createdAt: past(),
    });
    expect((await verify(post({ email, code: WRONG_CODE }))).status).toBe(429);
    await resend(post({ email }));
    expect((await verify(post({ email, code: WRONG_CODE }))).status).toBe(400);
  });

  it("KNOWN ISSUE SEC-02: parallel guesses exceed the limit of five", async () => {
    await createUser({ isActive: false });
    await createCode(email, code);
    const responses = await Promise.all(
      Array.from({ length: 25 }, () => verify(post({ email, code: WRONG_CODE })))
    );
    // A correct limit would let at most four guesses through before the block.
    const checked = responses.filter((r) => r.status === 400).length;
    expect(checked).toBeGreaterThan(4);
  });

  it("KNOWN ISSUE SEC-02: resending is unlimited and works for unknown emails", async () => {
    for (let i = 0; i < 10; i++) {
      const response = await resend(post({ email: "stranger@zonter.test" }));
      expect(response.status).toBe(200);
    }
    expect(sendMail).toHaveBeenCalledTimes(10);
  });

  it("KNOWN ISSUE SEC-01: the owner's code activates an attacker's password", async () => {
    const owner = { email, password: PASSWORD, name: "Owner", locale: "en" };
    await register(post(owner));
    const ownersCode = lastEmailedCode();
    await register(post({ ...owner, password: "attacker-password" }));

    expect((await verify(post({ email, code: ownersCode }))).status).toBe(200);
    const attacker = await login(post({ email, password: "attacker-password" }));
    expect(attacker.status).toBe(200);
    expect(sessionCookie(attacker)).toBeDefined();
  });

  it("activates, signs in and uses up the code when Telegram is down", async () => {
    const user = await createUser({ isActive: false });
    await createCode(email, code);
    telegramIsDown();
    const response = await verify(post({ email, code }));
    await runAfterResponse();
    expect(fetchDouble).toHaveBeenCalledOnce();
    expect(response.status).toBe(200);
    expect(await verifyToken(sessionCookie(response)!.value)).toEqual({
      userId: user.id,
      role: "USER",
    });
    expect((await prisma.user.findFirstOrThrow()).isActive).toBe(true);
    expect(await prisma.emailVerification.count()).toBe(0);
  });

  it("KNOWN ISSUE I18N-04: resent emails are always in Uzbek", async () => {
    await resend(post({ email, locale: "en" }));
    await register(
      post({ email: "uz@zonter.test", password: PASSWORD, name: "Uz", locale: "uz" })
    );
    const [resent, uzbek] = sendMail.mock.calls.map(([mail]) => mail.subject);
    expect(resent).toBe(uzbek);
  });
});
