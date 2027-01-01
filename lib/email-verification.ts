import { createHmac, randomInt } from "node:crypto";
import { Prisma, type User } from "@prisma/client";
import { deriveKey, sameDigest } from "@/lib/pending-registration";
import { prisma } from "@/lib/prisma";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const CODE_LIFETIME = MINUTE;
const RESEND_WAIT = MINUTE;
const MAX_CODES_PER_HOUR = 5;
const MAX_CODES_PER_DAY = 10;
const MAX_WRONG_CODES = 5;
const BLOCK_TIME = 10 * MINUTE;

type Tx = Prisma.TransactionClient;
type Account = Pick<User, "id" | "email" | "password">;

/** Load this with an account, to know whether it was ever open. */
export const OPENED_BEFORE = {
  policyAcceptances: { select: { id: true }, take: 1 },
} satisfies Prisma.UserInclude;

export type AccountWithHistory = Prisma.UserGetPayload<{ include: typeof OPENED_BEFORE }>;

/**
 * Locks the account's row, so everything that reads and then changes its codes,
 * password or status happens one request at a time. A transaction alone would
 * not do that: two could still read the same old values.
 *
 * Return results instead of throwing them: an error undoes the attempt count.
 * Keep slow work, such as hashing passwords and sending email, outside.
 */
export function withLockedUser<T>(
  where: { id: string } | { email: string },
  work: (tx: Tx, user: AccountWithHistory | null) => Promise<T>
) {
  return prisma.$transaction(
    async (tx) => {
      const match =
        "id" in where
          ? Prisma.sql`"id" = ${where.id}`
          : Prisma.sql`"email" = ${where.email}`;
      await tx.$queryRaw`SELECT "id" FROM "User" WHERE ${match} FOR UPDATE`;
      return work(tx, await tx.user.findUnique({ where, include: OPENED_BEFORE }));
    },
    {
      // Each query must see what the previous lock holder saved.
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      maxWait: 5 * SECOND,
      timeout: 10 * SECOND,
    }
  );
}

/**
 * True for an account that somebody has closed. Acceptances are only saved when
 * an account opens, so this is not an unfinished registration. Opening it again
 * could give it, its organizations and its old sessions to another person.
 */
export const isClosed = (user: AccountWithHistory) =>
  !user.isActive && user.policyAcceptances.length > 0;

/**
 * Only an unfinished registration can be continued, or taken over by Google.
 * Active accounts, administrators and closed accounts never can.
 */
export function canVerifyEmail(user: AccountWithHistory | null): user is AccountWithHistory {
  return user !== null && !user.isActive && user.role === "USER" && !isClosed(user);
}

/** Bound to the account and its password, so a new password voids old codes. */
export function hashCode(account: Account, code: string) {
  return createHmac("sha256", deriveKey("email-verification-code"))
    .update(JSON.stringify([account.id, account.email, account.password, code]))
    .digest("hex");
}

// The id decides between codes created in the same millisecond.
const NEWEST_FIRST = [
  { createdAt: "desc" },
  { id: "desc" },
] satisfies Prisma.EmailVerificationOrderByWithRelationInput[];

export function findNewestCode(tx: Tx, email: string) {
  return tx.emailVerification.findFirst({
    where: { email },
    orderBy: NEWEST_FIRST,
  });
}

export type CodeRequest =
  | { status: "issued"; code: string; expiresAt: Date }
  | { status: "already_sent" }
  | {
      status: "limited";
      error: "TOO_MANY_ATTEMPTS" | "CODE_LIMIT_HOUR" | "CODE_LIMIT_DAY";
    };

/** Creates a code if the limits allow it. Call it with the account locked. */
export async function requestCode(tx: Tx, account: Account): Promise<CodeRequest> {
  const now = Date.now();
  const { email } = account;
  // Codes are kept until the email is verified, so they show what was sent.
  const recent = await tx.emailVerification.findMany({
    where: { email, createdAt: { gt: new Date(now - DAY) } },
    orderBy: NEWEST_FIRST,
  });
  const newest = recent.at(0);

  if (newest?.blockedUntil && newest.blockedUntil.getTime() > now) {
    return { status: "limited", error: "TOO_MANY_ATTEMPTS" };
  }
  if (newest && newest.createdAt.getTime() > now - RESEND_WAIT) {
    return { status: "already_sent" };
  }
  if (recent.length >= MAX_CODES_PER_DAY) {
    return { status: "limited", error: "CODE_LIMIT_DAY" };
  }
  const lastHour = recent.filter((c) => c.createdAt.getTime() > now - HOUR);
  if (lastHour.length >= MAX_CODES_PER_HOUR) {
    return { status: "limited", error: "CODE_LIMIT_HOUR" };
  }

  const code = randomInt(100_000, 1_000_000).toString();
  const expiresAt = new Date(now + CODE_LIFETIME);
  await tx.emailVerification.create({
    data: {
      email,
      codeHash: hashCode(account, code),
      expiresAt,
      createdAt: new Date(now),
      // A new code does not give new guesses. Only a finished block does.
      attempts: newest && !newest.blockedUntil ? newest.attempts : 0,
    },
  });
  return { status: "issued", code, expiresAt };
}

export type CodeCheck =
  | { status: "correct" }
  | { status: "missing" | "expired" | "wrong" | "blocked" }
  | { status: "now_blocked"; blockedUntil: Date };

/** Checks a code and counts a wrong one. Call it with the account locked. */
export async function checkCode(
  tx: Tx,
  account: Account,
  code: string
): Promise<CodeCheck> {
  const now = Date.now();
  const record = await findNewestCode(tx, account.email);

  if (!record) return { status: "missing" };
  if (record.blockedUntil && record.blockedUntil.getTime() > now) {
    return { status: "blocked" };
  }
  if (record.expiresAt.getTime() <= now) return { status: "expired" };
  if (sameDigest(record.codeHash, hashCode(account, code))) {
    return { status: "correct" };
  }

  const attempts = record.attempts + 1;
  const blockedUntil =
    attempts >= MAX_WRONG_CODES ? new Date(now + BLOCK_TIME) : null;
  await tx.emailVerification.update({
    where: { id: record.id },
    data: { attempts, blockedUntil },
  });
  return blockedUntil
    ? { status: "now_blocked", blockedUntil }
    : { status: "wrong" };
}
