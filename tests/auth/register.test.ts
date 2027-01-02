import bcrypt from "bcryptjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { POST as login } from "@/app/api/auth/login/route";
import { POST as register } from "@/app/api/auth/register/route";
import { POST as verify } from "@/app/api/auth/verify/route";
import { prisma } from "@/lib/prisma";
import en from "@/messages/en.json";
import ru from "@/messages/ru.json";
import uz from "@/messages/uz.json";
import { cookieJar, sendMail } from "../support/doubles";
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
const body = { email, password: PASSWORD, name: "New Player", locale: "en", ageConfirmed: true };

afterEach(() => vi.restoreAllMocks());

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

  it.each([
    ["a verified user", {}],
    ["an administrator", { role: "SUPER_ADMIN" }],
    ["an inactive administrator", { role: "SUPER_ADMIN", isActive: false }],
  ] as const)("refuses the email of %s and leaves it unchanged", async (_, data) => {
    const before = await createUser(data);
    const response = await register(post({ ...body, password: "other-password" }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "USER_EXISTS" });
    expect(await prisma.user.findUnique({ where: { email } })).toEqual(before);
    expect(sendMail).not.toHaveBeenCalled();
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it("does not issue a second code while one is still valid", async () => {
    await register(post(body));
    const response = await register(post(body));
    expect(await response.json()).toMatchObject({ toast: "existing_otp" });
    expect(sendMail).toHaveBeenCalledOnce();
  });

  it("issues a new code after the previous one expires", async () => {
    await createUser({ isActive: false });
    await createCode(email, "123456");
    await passTime();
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

  it("does not replace an unverified user's password within a minute", async () => {
    await register(post(body));
    const before = await prisma.user.findUniqueOrThrow({ where: { email } });
    const response = await register(
      post({ ...body, password: "attacker-password", name: "Attacker" })
    );
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: "existing_otp" });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(await prisma.user.findUnique({ where: { email } })).toEqual(before);
    expect(sendMail).toHaveBeenCalledOnce();
  });

  // Needed when an abandoned or false registration already uses the email.
  it("replacing it later voids the old code and the old browser", async () => {
    keepRegistration(await register(post(body)));
    const oldCode = lastEmailedCode();
    const oldCookies = new Map(cookieJar.values);
    await passTime();
    keepRegistration(await register(post({ ...body, password: "second-password" })));
    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    expect(await bcrypt.compare("second-password", user.password)).toBe(true);

    const newCode = lastEmailedCode();
    expect((await verify(post({ email, code: oldCode }))).status).toBe(400);
    const newCookies = new Map(cookieJar.values);
    cookieJar.values = oldCookies;
    expect((await verify(post({ email, code: newCode }))).status).toBe(401);
    cookieJar.values = newCookies;
    expect((await verify(post({ email, code: newCode }))).status).toBe(200);
  });

  it("the same password continues the registration in another browser", async () => {
    await register(post(body));
    const { password } = await prisma.user.findUniqueOrThrow({ where: { email } });
    keepRegistration(await register(post(body)));
    expect(await prisma.user.findUnique({ where: { email } })).toMatchObject({ password });
    expect((await verify(post({ email, code: lastEmailedCode() }))).status).toBe(200);
  });

  it("does not undo a password change that happens while it checks the password", async () => {
    await register(post(body));
    await passTime();
    const compare = bcrypt.compare.bind(bcrypt) as typeof bcrypt.compare;
    let newer: Response | undefined;
    vi.spyOn(bcrypt, "compare").mockImplementationOnce(async (password, hash) => {
      const same = await compare(password, hash);
      newer = await register(post({ ...body, password: "newer-password" }));
      return same;
    });

    const older = await register(post(body));
    expect(newer?.status).toBe(200);
    expect(older.status).toBe(429);
    expect(await older.json()).toEqual({ error: "existing_otp" });
    expect(older.headers.getSetCookie()).toEqual([]);

    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    expect(await compare("newer-password", user.password)).toBe(true);
    expect(sendMail).toHaveBeenCalledTimes(2);
    keepRegistration(newer!);
    expect((await verify(post({ email, code: lastEmailedCode() }))).status).toBe(200);
  });

  it("refuses to replace a password during a block", async () => {
    await createUser({ isActive: false });
    await createCode(email, "123456", {
      attempts: 5,
      blockedUntil: new Date(Date.now() + 600_000),
      createdAt: new Date(Date.now() - 61_000),
    });
    const before = await prisma.user.findUnique({ where: { email } });
    const response = await register(post({ ...body, password: "attacker-password" }));
    expect(response.status).toBe(429);
    expect(await prisma.user.findUnique({ where: { email } })).toEqual(before);
  });

  // Another website can send these without permission, unlike JSON.
  it.each(["text/plain", "application/x-www-form-urlencoded", "text/plain; application/json"])(
    "refuses a form sent as %s",
    async (type) => {
      const request = post(body);
      request.headers.set("content-type", type);
      const response = await register(request);
      expect(response.status).toBe(415);
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(await prisma.user.count()).toBe(0);
    }
  );

  it.each([
    ["malformed JSON", "not json"],
    ["null", "null"],
    ["no email", { ...body, email: undefined }],
    ["no name", { ...body, name: undefined }],
    ["a null name", { ...body, name: null }],
    ["an email filter", { ...body, email: { contains: "@" } }],
    ["a numeric password", { ...body, password: 12345678 }],
    ["a name object", { ...body, name: { set: "Name" } }],
    ["a locale list", { ...body, locale: ["en"] }],
  ])("refuses %s and saves nothing", async (_name, value) => {
    const response = await register(post(value));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "INVALID_REQUEST" });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(await prisma.user.count()).toBe(0);
    expect(sendMail).not.toHaveBeenCalled();
  });

  it.each(["\0", "New\0Player", "New Player\0"])(
    "refuses the name %j and creates nothing",
    async (name) => {
      const response = await register(post({ ...body, name }));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "INVALID_REQUEST" });
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(await prisma.user.count()).toBe(0);
      expect(await prisma.emailVerification.count()).toBe(0);
      expect(sendMail).not.toHaveBeenCalled();
    }
  );

  async function expectRefused(details: object, error: string) {
    const response = await register(post({ ...body, ...details }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(await prisma.user.count()).toBe(0);
    expect(await prisma.emailVerification.count()).toBe(0);
    expect(sendMail).not.toHaveBeenCalled();
  }

  // Formerly KNOWN ISSUE SEC-08.
  it.each(["", "x", "1234567"])("refuses the short password %j", (password) =>
    expectRefused({ password }, "PASSWORD_TOO_SHORT")
  );

  it.each([
    ["73 letters", "a".repeat(73)],
    ["37 Cyrillic letters", "\u0436".repeat(37)],
    ["19 emoji", "\ud83c\udfae".repeat(19)],
  ])("refuses a password of %s, which bcrypt would cut off", (_, password) =>
    expectRefused({ password }, "PASSWORD_TOO_LONG")
  );

  it.each([
    ["8 letters", "12345678"],
    ["72 letters", "a".repeat(72)],
    ["36 Cyrillic letters", "\u0436".repeat(36)],
  ])("accepts a password of %s", async (_, password) => {
    expect((await register(post({ ...body, password }))).status).toBe(200);
    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    expect(await bcrypt.compare(password, user.password)).toBe(true);
    expect(await bcrypt.compare(password.slice(0, -1), user.password)).toBe(false);
  });

  it.each([
    "", " ", "not-an-email", "@zonter.test", "player@", "player@zonter", "a b@c.test",
    " player@zonter.test", "player@zonter.test\n", "a@b@c.test",
    "a@b.test,c@d.test", "1,victim@x.test", "victim@x.test,1", "victim@x.test;",
    "<victim@x.test>", "1<victim@x.test>", '"1"<victim@x.test>', "(1)victim@x.test",
    "\x01victim@x.test", "vic\x1ftim@x.test", "victim@x.test\x7f", "a@x\x85y.test",
    "group:victim@x.test", "[1]victim@x.test", "a\\victim@x.test",
    `${"a".repeat(243)}@zonter.test`,
  ])("refuses the email %j", (value) =>
    expectRefused({ email: value }, "INVALID_EMAIL")
  );

  it.each([
    "first.last+tag@sub.zonter.test",
    "o'neil@zonter.test",
    `${"a".repeat(242)}@zonter.test`,
  ])("accepts the email %j and writes only to it", async (value) => {
    expect((await register(post({ ...body, email: value }))).status).toBe(200);
    expect(sendMail).toHaveBeenCalledOnce();
    expect(sendMail.mock.lastCall![0].to).toBe(value);
  });

  it.each(["", "    ", "Ann", " Ann "])("refuses the name %j", (name) =>
    expectRefused({ name }, "NAME_TOO_SHORT")
  );

  it.each(["Anna", "Player 1"])("accepts the name %j", async (name) => {
    expect((await register(post({ ...body, name }))).status).toBe(200);
  });

  it.each([
    "INVALID_REQUEST",
    "NAME_TOO_SHORT",
    "INVALID_EMAIL",
    "PASSWORD_TOO_SHORT",
    "PASSWORD_TOO_LONG",
    "AGE_CONFIRMATION_REQUIRED",
  ] as const)("explains %s in every language", (error) => {
    const texts = [uz, ru, en].map(({ Auth }) => Auth[error]);
    expect(texts.every(Boolean)).toBe(true);
    expect(new Set(texts).size).toBe(3);
  });

  it("does not change a pending account when the new details are refused", async () => {
    await register(post(body));
    const before = await prisma.user.findFirst();
    for (const details of [{ password: "x" }, { password: "a".repeat(73) }, { name: "" }]) {
      expect((await register(post({ ...body, ...details }))).status).toBe(400);
    }
    expect(await prisma.user.findFirst()).toEqual(before);
    expect(sendMail).toHaveBeenCalledOnce();
  });

  it.each([
    ["a short password", email, "x"],
    ["a password over 72 bytes", email, "a".repeat(80)],
    ["an email the rules now refuse", "old,player@zonter.test", PASSWORD],
  ])("still signs in an existing account with %s", async (_, address, password) => {
    await createUser({ email: address, password: await bcrypt.hash(password, 4) });
    const response = await login(post({ email: address, password }));
    expect(response.status).toBe(200);
    expect(sessionCookie(response)?.value).toBeTruthy();
  });

  it("SEC-09: email case does not create a separate account", async () => {
    const before = await createUser();
    const response = await register(post({ ...body, email: "Player@zonter.test" }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "USER_EXISTS" });
    expect(await prisma.user.findMany()).toEqual([before]);
    expect(sendMail).not.toHaveBeenCalled();
  });
});
