import bcrypt from "bcryptjs";
import type { Prisma, User } from "@prisma/client";
import { SignJWT } from "jose";
import { NextResponse } from "next/server";
import { hashCode } from "@/lib/email-verification";
import { rememberRegistration } from "@/lib/pending-registration";
import { AGE_POLICY, type AgeConsent } from "@/lib/policy-acceptance";
import { prisma } from "@/lib/prisma";
import type { JwtPayload } from "@/lib/jwt";
import { PENDING_REGISTRATION_COOKIE } from "@/lib/session-cookie";
import { cookieJar, sendMail } from "./doubles";

export const PASSWORD = "correct-horse-battery";
export const WRONG_CODE = "000000"; // Real codes start at 100000.

export function post(body: unknown) {
  return new Request("http://localhost:3000/api/test", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

export function logoutRequest(site?: string) {
  return new Request("http://localhost:3000/api/auth/logout", {
    method: "POST",
    headers: site === undefined ? {} : { "Sec-Fetch-Site": site },
  });
}

/** What an account has once its owner has confirmed the current statement. */
export const ageAcceptance = {
  type: "AGE_18_PLUS",
  version: AGE_POLICY.version,
  locale: "EN",
} satisfies Prisma.PolicyAcceptanceCreateWithoutUserInput;

/**
 * An active account has confirmed the age, like every account that the app has
 * opened. Use ageConfirmed: false for one from before that was asked. An
 * inactive account never has an acceptance here: it was never open.
 */
export async function createUser(
  data: Partial<Prisma.UserCreateInput> = {},
  { ageConfirmed = data.isActive ?? true } = {}
) {
  return prisma.user.create({
    data: {
      email: "player@zonter.test",
      name: "Test Player",
      isActive: true,
      ...(ageConfirmed && { policyAcceptances: { create: ageAcceptance } }),
      ...data,
      password: data.password ?? (await bcrypt.hash(PASSWORD, 4)),
    },
  });
}

/** Saves a code as the app would. Create its user first. */
export async function createCode(
  email: string,
  code: string,
  data: Partial<Prisma.EmailVerificationCreateInput> = {}
) {
  const user = await prisma.user.findUniqueOrThrow({ where: { email } });
  return prisma.emailVerification.create({
    data: {
      email,
      codeHash: hashCode(user, code),
      expiresAt: new Date(Date.now() + 60_000),
      ...data,
    },
  });
}

/** Moves every saved code into the past, as if this much time had gone by. */
export async function passTime(milliseconds = 61_000) {
  const earlier = (date: Date) => new Date(date.getTime() - milliseconds);
  for (const record of await prisma.emailVerification.findMany()) {
    await prisma.emailVerification.update({
      where: { id: record.id },
      data: {
        createdAt: earlier(record.createdAt),
        expiresAt: earlier(record.expiresAt),
        blockedUntil: record.blockedUntil && earlier(record.blockedUntil),
      },
    });
  }
}

/** Keeps the registration cookie from a response, as the browser would. */
export function keepRegistration<T extends Response>(response: T) {
  const cookie = (response as unknown as NextResponse).cookies.get(
    PENDING_REGISTRATION_COOKIE
  );
  if (cookie) cookieJar.set(cookie.name, cookie.value);
  return response;
}

/** Makes this the browser in which the user registered and confirmed their age. */
export async function startRegistration(
  user: Pick<User, "id" | "password">,
  ageConsent: AgeConsent | null = { version: AGE_POLICY.version, locale: "en" }
) {
  const response = NextResponse.json({});
  await rememberRegistration(response, user, ageConsent ?? undefined);
  keepRegistration(response);
}

/** Reads the six-digit code from the most recent email. */
export function lastEmailedCode() {
  const mail = sendMail.mock.lastCall?.[0];
  const code = mail?.html.replace(/<style[\s\S]*?<\/style>/g, "").match(
    /(?<![#\w])\d{6}(?!\w)/
  )?.[0];
  if (!code) throw new Error("No verification code was emailed.");
  return code;
}

export function sessionCookie(response: Response) {
  return (response as NextResponse).cookies.get("token");
}

export function signTestToken(
  payload: JwtPayload,
  { secret = process.env.JWT_SECRET!, expiresAt = Date.now() + 60_000 } = {}
) {
  return new SignJWT(payload)
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime(Math.floor(expiresAt / 1000))
    .sign(new TextEncoder().encode(secret));
}
