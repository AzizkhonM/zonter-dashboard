import { randomUUID } from "node:crypto";
import { jwtVerify, SignJWT } from "jose";
import { cookies } from "next/headers";
import { normalizeEmail } from "@/lib/account-rules";
import type { GoogleIdentity } from "@/lib/google-sign-in";
import { deriveKey } from "@/lib/pending-registration";
import {
  PENDING_GOOGLE_COOKIE,
  setPendingGoogleCookie,
  type CookieWriter,
} from "@/lib/session-cookie";

/**
 * Remembers what Google has just confirmed until the person confirms their age.
 * It is not a login: it can only open an account that is new or unverified, so
 * it is useless once that has happened.
 */
const AUDIENCE = "pending-google";
const TEN_MINUTES = 10 * 60;

// Its own key, so no other token of ours can ever be used as this one.
const key = () => deriveKey("pending-google");

export async function rememberGoogleSignIn(
  cookies: CookieWriter,
  { email, name }: GoogleIdentity
) {
  const token = await new SignJWT({ email, name })
    .setProtectedHeader({ alg: "HS256" })
    .setAudience(AUDIENCE)
    .setJti(randomUUID())
    .setIssuedAt()
    .setExpirationTime(`${TEN_MINUTES}s`)
    .sign(key());

  setPendingGoogleCookie(cookies, token, TEN_MINUTES);
}

/**
 * The Google sign-in waiting in this browser, or null. Its `id` belongs to this
 * one answer from Google. The page sends it back, so a confirmation never counts
 * for another person who has signed in to Google in a second tab.
 */
export async function readGoogleSignIn(): Promise<(GoogleIdentity & { id: string }) | null> {
  const token = (await cookies()).get(PENDING_GOOGLE_COOKIE)?.value;
  if (!token) return null;

  try {
    const { payload } = await jwtVerify(token, key(), {
      algorithms: ["HS256"],
      audience: AUDIENCE,
      requiredClaims: ["exp", "jti"],
    });
    const { jti: id, email, name } = payload;
    return typeof id === "string" && typeof email === "string" && typeof name === "string"
      ? { id, email: normalizeEmail(email), name }
      : null;
  } catch {
    return null;
  }
}
