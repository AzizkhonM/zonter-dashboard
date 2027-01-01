import bcrypt from "bcryptjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { POST as login } from "@/app/api/auth/login/route";
import { POST as register } from "@/app/api/auth/register/route";
import { POST as verify } from "@/app/api/auth/verify/route";
import { verifyToken } from "@/lib/jwt";
import { prisma } from "@/lib/prisma";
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
} from "../support/helpers";

const email = "player@zonter.test";

afterEach(() => vi.restoreAllMocks());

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
    expect(fetchDouble).not.toHaveBeenCalled();
  });

  it("sends an administrator to the admin area", async () => {
    await createUser({ role: "SUPER_ADMIN" });
    const response = await login(post({ email, password: PASSWORD }));
    expect(await response.json()).toMatchObject({
      role: "SUPER_ADMIN",
      redirectTo: "/admin",
    });
  });

  // Before Step 6, Google sign-in could leave somebody else's password behind.
  it.each([true, false])("rejects a Google account's password (active: %s)", async (isActive) => {
    const before = await createUser({ authProvider: "GOOGLE", isActive });
    const response = await login(post({ email, password: PASSWORD }));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "INVALID_CREDENTIALS" });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(await prisma.user.findMany()).toEqual([before]);
    expect(await prisma.emailVerification.count()).toBe(0);
    expect(sendMail).not.toHaveBeenCalled();
    await runAfterResponse();
    expect(fetchDouble).not.toHaveBeenCalled();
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

    keepRegistration(response);
    const confirmation = { ageConfirmed: true, locale: "en" }; // Login never asks for it.
    expect((await verify(post({ email, code: lastEmailedCode(), ...confirmation }))).status).toBe(200);
  });

  it("does not start verification for a form sent by another website", async () => {
    await createUser({ isActive: false });
    const request = post({ email, password: PASSWORD, locale: "en" });
    request.headers.set("content-type", "text/plain");
    const response = await login(request);
    expect(response.status).toBe(415);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(sendMail).not.toHaveBeenCalled();
  });

  it("does not email a code to an inactive administrator", async () => {
    await createUser({ isActive: false, role: "SUPER_ADMIN" });
    const response = await login(post({ email, password: PASSWORD, locale: "en" }));
    expect(response.status).toBe(403);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(sendMail).not.toHaveBeenCalled();
    expect(await prisma.emailVerification.count()).toBe(0);
  });

  it("does not continue a registration whose password changes meanwhile", async () => {
    await createUser({ isActive: false });
    const compare = bcrypt.compare.bind(bcrypt) as typeof bcrypt.compare;
    let newer: Response | undefined;
    vi.spyOn(bcrypt, "compare").mockImplementationOnce(async (password, hash) => {
      const valid = await compare(password, hash);
      newer = await register(
        post({ email, password: "newer-password", name: "Newer", locale: "en", ageConfirmed: true })
      );
      // Late enough for another code, which this login must not request.
      await passTime();
      return valid;
    });

    const response = await login(post({ email, password: PASSWORD, locale: "en" }));
    expect(newer?.status).toBe(200);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: "Email not verified",
      code: "EMAIL_NOT_VERIFIED",
    });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(sendMail).toHaveBeenCalledOnce();
    expect(await prisma.emailVerification.count()).toBe(1);
  });

  it("does not issue a second code while one is still valid", async () => {
    await createUser({ isActive: false });
    await createCode(email, "123456");
    const response = await login(post({ email, password: PASSWORD, locale: "en" }));

    expect(await response.json()).toMatchObject({ toast: "existing_otp" });
    expect(sendMail).not.toHaveBeenCalled();
    expect(await prisma.emailVerification.count()).toBe(1);
  });

  it("does not use Telegram", async () => {
    const user = await createUser();
    const response = await login(post({ email, password: PASSWORD }));
    await runAfterResponse();
    expect(fetchDouble).not.toHaveBeenCalled();
    expect(response.status).toBe(200);
    expect(await verifyToken(sessionCookie(response)!.value)).toEqual({
      userId: user.id,
      role: "USER",
    });
  });

  it.each([
    ["malformed JSON", "not json"],
    ["an empty body", ""],
    ["null", "null"],
    ["a list", []],
    ["no email", { password: PASSWORD }],
    ["no password", { email }],
    ["an email filter", { email: { contains: "@" }, password: PASSWORD }],
    ["a password list", { email, password: [PASSWORD] }],
    ["a numeric locale", { email, password: PASSWORD, locale: 1 }],
  ])("refuses %s", async (_name, body) => {
    await createUser();
    const response = await login(post(body));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "INVALID_REQUEST" });
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it("marks the cookie Secure", async () => {
    await createUser();
    const response = await login(post({ email, password: PASSWORD }));
    expect(sessionCookie(response)?.secure).toBe(true);
  });
});
