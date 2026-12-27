import { createHash } from "node:crypto";
import bcrypt from "bcryptjs";
import type { Prisma } from "@prisma/client";
import { SignJWT } from "jose";
import type { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import type { JwtPayload } from "@/lib/jwt";
import { sendMail } from "./doubles";

export const PASSWORD = "correct-horse-battery";
export const WRONG_CODE = "000000"; // Real codes start at 100000.

export function post(body: unknown) {
  return new Request("http://localhost:3000/api/test", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

export async function createUser(data: Partial<Prisma.UserCreateInput> = {}) {
  return prisma.user.create({
    data: {
      email: "player@zonter.test",
      name: "Test Player",
      isActive: true,
      ...data,
      password: data.password ?? (await bcrypt.hash(PASSWORD, 4)),
    },
  });
}

export function createCode(
  email: string,
  code: string,
  data: Partial<Prisma.EmailVerificationCreateInput> = {}
) {
  return prisma.emailVerification.create({
    data: {
      email,
      codeHash: createHash("sha256").update(code).digest("hex"),
      expiresAt: new Date(Date.now() + 60_000),
      ...data,
    },
  });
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
