import { describe, expect, it } from "vitest";
import { POST as login } from "@/app/api/auth/login/route";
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
} from "../support/helpers";

const email = "player@zonter.test";

describe("login", () => {
  it("signs in a verified user", async () => {
    const user = await createUser();
    const response = await login(post({ email, password: PASSWORD }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      success: true,
      role: "USER",
      redirectTo: "/dashboard",
    });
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
    await runAfterResponse();
    expect(fetchDouble).toHaveBeenCalledOnce();
  });

  it("sends an administrator to the admin area", async () => {
    await createUser({ role: "SUPER_ADMIN" });
    const response = await login(post({ email, password: PASSWORD }));
    expect(await response.json()).toMatchObject({
      role: "SUPER_ADMIN",
      redirectTo: "/admin",
    });
  });

  it.each([
    ["a wrong password", { email, password: "wrong-password" }],
    ["an unknown email", { email: "nobody@zonter.test", password: PASSWORD }],
  ])("rejects %s", async (_name, body) => {
    await createUser();
    const response = await login(post(body));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "INVALID_CREDENTIALS" });
    expect(sessionCookie(response)).toBeUndefined();
  });

  it("emails a code instead of signing in an unverified user", async () => {
    await createUser({ isActive: false });
    const response = await login(post({ email, password: PASSWORD, locale: "en" }));

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      code: "EMAIL_NOT_VERIFIED",
      toast: "new_otp",
    });
    expect(sessionCookie(response)).toBeUndefined();
    expect(sendMail.mock.lastCall![0]).toMatchObject({ to: email });
    expect(lastEmailedCode()).toMatch(/^\d{6}$/);
  });

  it("does not issue a second code while one is still valid", async () => {
    await createUser({ isActive: false });
    await createCode(email, "123456");
    const response = await login(post({ email, password: PASSWORD, locale: "en" }));

    expect(await response.json()).toMatchObject({ toast: "existing_otp" });
    expect(sendMail).not.toHaveBeenCalled();
    expect(await prisma.emailVerification.count()).toBe(1);
  });

  it("still works when Telegram is down", async () => {
    const user = await createUser();
    telegramIsDown();
    const response = await login(post({ email, password: PASSWORD }));
    await runAfterResponse();
    expect(fetchDouble).toHaveBeenCalledOnce();
    expect(response.status).toBe(200);
    expect(await verifyToken(sessionCookie(response)!.value)).toEqual({
      userId: user.id,
      role: "USER",
    });
  });

  it("KNOWN ISSUE CODE-03: throws on a malformed body", async () => {
    await expect(login(post("not json"))).rejects.toThrow("SyntaxError");
  });

  it("marks the cookie Secure", async () => {
    await createUser();
    const response = await login(post({ email, password: PASSWORD }));
    expect(sessionCookie(response)?.secure).toBe(true);
  });
});
