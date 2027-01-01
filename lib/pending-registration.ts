import { createHmac, timingSafeEqual } from "node:crypto";
import type { User } from "@prisma/client";
import { jwtVerify, SignJWT } from "jose";
import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { restoreAgeConsent, type AgeConsent } from "@/lib/policy-acceptance";
import {
  PENDING_REGISTRATION_COOKIE,
  setPendingRegistrationCookie,
} from "@/lib/session-cookie";

/**
 * An emailed code only proves who owns the inbox. Anyone can register someone
 * else's email, so the code must also be entered in the browser that chose the
 * password. That browser holds the signed token below.
 */
const LIFETIME_SECONDS = 60 * 60;
const AUDIENCE = "pending-registration";
const MAX_BODY_BYTES = 16 * 1024;

type Account = Pick<User, "id" | "password">;

/**
 * Every purpose gets its own key. A registration token is therefore not even
 * correctly signed as a login token, and the other way round.
 */
export function deriveKey(purpose: string) {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error("JWT_SECRET_MISSING");
  return createHmac("sha256", secret).update(`zonter:${purpose}`).digest();
}

/** Changes with the password, without revealing anything about its hash. */
function fingerprint({ id, password }: Account) {
  return createHmac("sha256", deriveKey("registration-fingerprint"))
    .update(JSON.stringify([id, password]))
    .digest("hex");
}

/** Constant-time comparison of two hex digests. */
export function sameDigest(a: string, b: string) {
  const [left, right] = [Buffer.from(a), Buffer.from(b)];
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Only a registration passes the age consent. A login with the right password
 * continues a registration too, but nobody has confirmed their age there.
 */
export async function rememberRegistration(
  response: NextResponse,
  account: Account,
  ageConsent?: AgeConsent
) {
  const token = await new SignJWT({
    registration: fingerprint(account),
    ...(ageConsent && { ageConsent }),
  })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(account.id)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(`${LIFETIME_SECONDS}s`)
    .sign(deriveKey(AUDIENCE));
  setPendingRegistrationCookie(response.cookies, token, LIFETIME_SECONDS);
}

/** The registration this browser started, or null. */
export async function readRegistration() {
  const token = (await cookies()).get(PENDING_REGISTRATION_COOKIE)?.value;
  if (!token) return null;

  const key = deriveKey(AUDIENCE);
  try {
    const { payload } = await jwtVerify(token, key, {
      algorithms: ["HS256"],
      audience: AUDIENCE,
      requiredClaims: ["exp", "sub", "registration"],
    });
    const { sub: userId, registration, ageConsent } = payload;
    if (typeof userId !== "string" || typeof registration !== "string") {
      return null;
    }

    return {
      userId,
      /** False once somebody has registered again with another password. */
      isFor: (account: Account) =>
        account.id === userId && sameDigest(registration, fingerprint(account)),
      /** Given together with this password, or null. Check isFor() first. */
      ageConsent: restoreAgeConsent(ageConsent),
    };
  } catch {
    return null;
  }
}

/**
 * This browser has no registration it can continue: the cookie is missing,
 * expired or invalid, or no longer fits the account. The page then starts over.
 * One answer for all of them, so it does not say what happened to the account.
 */
export function registrationExpired() {
  return NextResponse.json(
    { error: "REGISTRATION_SESSION_EXPIRED" },
    { status: 401 }
  );
}

/**
 * Other websites cannot send JSON here without permission. Without this check a
 * hidden form could plant its own registration in a visitor's browser.
 */
function isJsonRequest(req: Request) {
  const type = req.headers.get("content-type")?.split(";")[0].trim();
  return type?.toLowerCase() === "application/json";
}

export function invalidRequest(status = 400) {
  return NextResponse.json({ error: "INVALID_REQUEST" }, { status });
}

// PostgreSQL text cannot contain NUL. Other fields never reach it as text.
const DATABASE_FIELDS = ["email", "name"];

/** Returns null, without reading the rest, once the body is over the limit. */
async function readBody(req: Request) {
  if (Number(req.headers.get("content-length")) > MAX_BODY_BYTES) return null;
  if (!req.body) return "";

  // The header can be missing or wrong, so the received bytes count.
  const reader = req.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      reader.cancel().catch(() => {});
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

/**
 * Reads text fields from a JSON body. Returns the response to send instead if
 * the request is too large, is not JSON or a field is not text. It does not check what the
 * text says, except for a NUL that the database would refuse. `ageConfirmed` is
 * returned as it was sent, so it can be anything.
 */
export async function readTextFields<
  Required extends string,
  Optional extends string = never,
>(req: Request, required: Required[], optional: Optional[] = []) {
  if (!isJsonRequest(req)) return invalidRequest(415);

  const text = await readBody(req);
  if (text === null) return invalidRequest(413);

  let body: Record<string, unknown> | null;
  try {
    body = JSON.parse(text);
  } catch {
    return invalidRequest();
  }

  const valid =
    required.every((field) => {
      const value = body?.[field];
      return (
        typeof value === "string" &&
        !(DATABASE_FIELDS.includes(field) && value.includes("\0"))
      );
    }) &&
    optional.every((field) =>
      ["string", "undefined"].includes(typeof body?.[field])
    );
  return valid
    ? (body as Record<Required, string> &
        Partial<Record<Optional, string>> & { ageConfirmed?: unknown })
    : invalidRequest();
}
