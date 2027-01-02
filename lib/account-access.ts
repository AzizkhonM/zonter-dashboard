import { createHmac } from "node:crypto";
import type { User } from "@prisma/client";
import { cookies } from "next/headers";
import { verifyToken, type JwtPayload } from "@/lib/jwt";
import { deriveKey, sameDigest } from "@/lib/pending-registration";
import { AGE_POLICY } from "@/lib/policy-acceptance";
import { prisma } from "@/lib/prisma";
import { logError } from "@/lib/safe-log";

/** Why a request is refused, with the answer of the API. */
export const REFUSALS = {
  "no-session": { error: "UNAUTHORIZED", status: 401 },
  "invalid-session": { error: "INVALID_TOKEN", status: 401 },
  "wrong-role": { error: "FORBIDDEN", status: 403 },
  missing: { error: "USER_NOT_FOUND", status: 404 },
  inactive: { error: "FORBIDDEN", status: 403 },
  "role-changed": { error: "FORBIDDEN", status: 403 },
  "age-unconfirmed": { error: "AGE_CONFIRMATION_REQUIRED", status: 403 },
  unavailable: { error: "SERVICE_UNAVAILABLE", status: 503 },
} as const;

type Refusal = keyof typeof REFUSALS;

export type AccountCheck =
  | { status: "active"; session: JwtPayload }
  // The confirmation page shows the email.
  | { status: "age-unconfirmed"; session: JwtPayload; email: string }
  | { status: Exclude<Refusal, "age-unconfirmed">; session: JwtPayload | null };

const readToken = async () => (await cookies()).get("token")?.value;

/** Why this session can never work again, or null if it still fits its account. */
export function whyRevoked(
  account: Pick<User, "role" | "isActive"> | null,
  session: JwtPayload
) {
  if (!account) return "missing";
  if (!account.isActive) return "inactive";
  return account.role === session.role ? null : "role-changed";
}

/**
 * Decides whether this request may use an account. The cookie can be up to seven
 * days old, so the account itself decides on every request.
 *
 * With a role, the account must also have the role that the route requires. That
 * comes later, so a revoked session is recognized on every route.
 *
 * The age confirmation comes last: only somebody who could use the route
 * otherwise is asked for it. It must be for the statement published now.
 */
export async function checkAccount(role?: JwtPayload["role"]): Promise<AccountCheck> {
  const token = await readToken();
  if (!token) return { status: "no-session", session: null };

  let session: JwtPayload;
  try {
    session = await verifyToken(token);
  } catch {
    return { status: "invalid-session", session: null };
  }

  let account;
  try {
    account = await prisma.user.findUnique({
      where: { id: session.userId },
      select: {
        email: true,
        role: true,
        isActive: true,
        policyAcceptances: {
          where: { type: "AGE_18_PLUS", version: AGE_POLICY.version },
          select: { id: true },
          take: 1,
        },
      },
    });
  } catch (error) {
    // Nothing is known about the account, so nobody gets in and nobody is
    // signed out.
    logError("ACCOUNT_CHECK_FAILED", error);
    return { status: "unavailable", session };
  }

  const revoked = whyRevoked(account, session);
  if (!account || revoked) return { status: revoked ?? "missing", session };
  if (role && session.role !== role) return { status: "wrong-role", session };
  if (account.policyAcceptances.length === 0) {
    return { status: "age-unconfirmed", session, email: account.email };
  }
  return { status: "active", session };
}

/** True only if the database confirmed that this session can never work again. */
export const isRevoked = ({ status }: AccountCheck) =>
  status === "missing" || status === "inactive" || status === "role-changed";

/**
 * Names the account and the version for which a confirmation page was made. Only
 * compare it with the account of the session: it never decides whose account it
 * is. It is the same for every session of that account.
 */
export const ageConfirmationFor = (userId: string, version: string) =>
  createHmac("sha256", deriveKey("age-confirmation"))
    .update(JSON.stringify([userId, version]))
    .digest("hex");

const proofFor = (token: string) =>
  createHmac("sha256", deriveKey("end-revoked-session")).update(token).digest("hex");

/**
 * Pages cannot change cookies, so they send a revoked session to this address.
 * The proof belongs to this one session and only the server can create it, so
 * another website cannot make a working link.
 */
export async function endSessionPath(locale: string) {
  const query = new URLSearchParams({ locale, proof: proofFor((await readToken()) ?? "") });
  return `/api/auth/end-revoked-session?${query}`;
}

export async function hasEndSessionProof(proof: string | null) {
  const token = await readToken();
  return Boolean(token && proof && sameDigest(proof, proofFor(token)));
}
