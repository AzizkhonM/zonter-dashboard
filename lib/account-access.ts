import { createHmac } from "node:crypto";
import { cookies } from "next/headers";
import { verifyToken, type JwtPayload } from "@/lib/jwt";
import { deriveKey, sameDigest } from "@/lib/pending-registration";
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
  unavailable: { error: "SERVICE_UNAVAILABLE", status: 503 },
} as const;

type Refusal = keyof typeof REFUSALS;

export type AccountCheck =
  | { status: "active"; session: JwtPayload }
  | { status: Refusal; session: JwtPayload | null };

const readToken = async () => (await cookies()).get("token")?.value;

/**
 * Decides whether this request may use an account. The cookie can be up to seven
 * days old, so the account itself decides on every request.
 *
 * With a role, the account must also have the role that the route requires. That
 * comes last, so a revoked session is recognized on every route.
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
      select: { role: true, isActive: true },
    });
  } catch (error) {
    // Nothing is known about the account, so nobody gets in and nobody is
    // signed out.
    logError("ACCOUNT_CHECK_FAILED", error);
    return { status: "unavailable", session };
  }

  if (!account) return { status: "missing", session };
  if (!account.isActive) return { status: "inactive", session };
  if (account.role !== session.role) return { status: "role-changed", session };
  if (role && session.role !== role) return { status: "wrong-role", session };
  return { status: "active", session };
}

/** True only if the database confirmed that this session can never work again. */
export const isRevoked = ({ status }: AccountCheck) =>
  status === "missing" || status === "inactive" || status === "role-changed";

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
