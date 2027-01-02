import bcrypt from "bcryptjs";
import { beforeEach, describe, expect, it } from "vitest";
import { PATCH as changePassword } from "@/app/api/profile/password/route";
import { signToken } from "@/lib/jwt";
import { prisma } from "@/lib/prisma";
import en from "@/messages/en.json";
import ru from "@/messages/ru.json";
import uz from "@/messages/uz.json";
import { cookieJar } from "../support/doubles";
import { createUser, PASSWORD, post } from "../support/helpers";

async function signIn(password = PASSWORD) {
  const user = await createUser({ password: await bcrypt.hash(password, 4) });
  cookieJar.set("token", await signToken({ userId: user.id, role: user.role }));
}

const change = (newPassword: string, currentPassword = PASSWORD) =>
  changePassword(post({ currentPassword, newPassword, confirmPassword: newPassword }));

const savedPassword = async () => (await prisma.user.findFirstOrThrow()).password;

describe("changing the password", () => {
  beforeEach(() => cookieJar.values.clear());

  it.each([
    ["PASSWORD_TOO_SHORT", "7 letters", "1234567"],
    ["PASSWORD_TOO_LONG", "73 letters", "a".repeat(73)],
    ["PASSWORD_TOO_LONG", "37 Cyrillic letters", "\u0436".repeat(37)],
  ])("answers %s for %s and keeps the old password", async (error, _, password) => {
    await signIn();
    const before = await savedPassword();
    const response = await change(password);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error });
    expect(await savedPassword()).toBe(before);
  });

  it.each([
    ["8 letters", "12345678"],
    ["72 letters", "a".repeat(72)],
    ["36 Cyrillic letters", "\u0436".repeat(36)],
  ])("accepts %s", async (_, password) => {
    await signIn();
    expect((await change(password)).status).toBe(200);
    expect(await bcrypt.compare(password, await savedPassword())).toBe(true);
  });

  it.each(["x", "1234567"])("lets a user replace the old password %j", async (old) => {
    await signIn(old);
    expect((await change("long-enough", old)).status).toBe(200);
    expect(await bcrypt.compare("long-enough", await savedPassword())).toBe(true);
  });

  it.each(["", "x", "wrong-password"])("refuses the wrong current password %j", async (wrong) => {
    await signIn("1234567");
    const before = await savedPassword();
    const response = await change("long-enough", wrong);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "INVALID_CURRENT_PASSWORD" });
    expect(await savedPassword()).toBe(before);
  });

  it("lets a user replace a password that is over the limit", async () => {
    const old = "a".repeat(80);
    await signIn(old);
    expect((await change("a-shorter-password", old)).status).toBe(200);
  });
});

it("explains the password limit in every language", () => {
  const texts = [uz, ru, en].flatMap(({ Auth, Dashboard }) => [
    Auth.errors.passwordTooLong,
    Dashboard.profile.passwordErrors.maxLength,
  ]);
  expect(texts.every(Boolean)).toBe(true);
  expect(new Set(texts).size).toBe(3);
});
