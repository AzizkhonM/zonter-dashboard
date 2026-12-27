import bcrypt from "bcryptjs";
import { describe, expect, it } from "vitest";
import { POST as register } from "@/app/api/auth/register/route";
import { prisma } from "@/lib/prisma";
import { sendMail } from "../support/doubles";
import {
  createCode,
  createUser,
  lastEmailedCode,
  PASSWORD,
  post,
  sessionCookie,
} from "../support/helpers";

const email = "player@zonter.test";
const body = { email, password: PASSWORD, name: "New Player", locale: "en" };

describe("registration", () => {
  it("creates an inactive user, emails a code and does not sign in", async () => {
    const response = await register(post(body));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, toast: "new_otp" });
    expect(sessionCookie(response)).toBeUndefined();

    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    expect(user).toMatchObject({
      name: "New Player",
      role: "USER",
      isActive: false,
      authProvider: "LOCAL",
    });
    expect(await bcrypt.compare(PASSWORD, user.password)).toBe(true);

    const record = await prisma.emailVerification.findFirstOrThrow();
    expect(record.codeHash).not.toContain(lastEmailedCode());
  });

  it("issues a code that is valid for 60 seconds", async () => {
    const before = Date.now();
    await register(post(body));
    const { expiresAt } = await prisma.emailVerification.findFirstOrThrow();
    expect(expiresAt.getTime()).toBeGreaterThanOrEqual(before + 60_000);
    expect(expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 60_000);
  });

  it("refuses an email that is already verified and leaves it unchanged", async () => {
    const before = await createUser();
    const response = await register(post({ ...body, password: "other-password" }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "USER_EXISTS" });
    expect(await prisma.user.findUnique({ where: { email } })).toEqual(before);
    expect(sendMail).not.toHaveBeenCalled();
  });

  it("does not issue a second code while one is still valid", async () => {
    await register(post(body));
    const response = await register(post(body));
    expect(await response.json()).toMatchObject({ toast: "existing_otp" });
    expect(sendMail).toHaveBeenCalledOnce();
  });

  it("issues a new code after the previous one expires", async () => {
    await createUser({ isActive: false });
    await createCode(email, "123456", { expiresAt: new Date(Date.now() - 1000) });
    const response = await register(post(body));
    expect(await response.json()).toMatchObject({ toast: "new_otp" });
    expect(sendMail).toHaveBeenCalledOnce();
  });

  it("returns SERVER_ERROR when the email cannot be sent", async () => {
    sendMail.mockRejectedValueOnce(new Error("SMTP unavailable"));
    const response = await register(post(body));
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "SERVER_ERROR" });
  });

  it("KNOWN ISSUE SEC-01: anyone can replace an unverified user's password", async () => {
    await register(post(body));
    await register(post({ ...body, password: "attacker-password" }));
    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    expect(await bcrypt.compare("attacker-password", user.password)).toBe(true);
  });

  it("KNOWN ISSUE SEC-08: the server accepts a one-character password", async () => {
    const response = await register(post({ ...body, password: "x" }));
    expect(response.status).toBe(200);
  });

  it("KNOWN ISSUE SEC-09: email case creates a separate account", async () => {
    await createUser();
    const response = await register(post({ ...body, email: "Player@zonter.test" }));
    expect(response.status).toBe(200);
    expect(await prisma.user.count()).toBe(2);
  });
});
