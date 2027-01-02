import { Prisma, type User } from "@prisma/client";
import type { Account, Profile, User as GoogleUser } from "next-auth";
import { isValidEmail, normalizeEmail } from "@/lib/account-rules";
import {
  canVerifyEmail,
  OPENED_BEFORE,
  withLockedUser,
  type AccountWithHistory,
} from "@/lib/email-verification";
import { saveAgeAcceptance, type AgeConsent } from "@/lib/policy-acceptance";
import { prisma } from "@/lib/prisma";

type GoogleAnswer = {
  user: GoogleUser;
  account?: Account | null;
  profile?: Profile;
};

/** What Google has confirmed about a person. */
export type GoogleIdentity = { email: string; name: string };

/** The email, if Google itself says that it belongs to this person. */
function verifiedEmail({ user, account, profile }: GoogleAnswer) {
  // Only the value true counts: not the text "true" and not a missing claim.
  if (account?.provider !== "google" || profile?.email_verified !== true) {
    return null;
  }
  const { email } = user;
  if (typeof email !== "string" || !isValidEmail(email)) return null;

  // Auth.js has changed every letter to lowercase, not only A-Z. That could be
  // another address than the one Google confirmed.
  const confirmed = normalizeEmail(profile.email ?? email);
  return confirmed === normalizeEmail(email) ? confirmed : null;
}

function usableName(name: unknown) {
  return typeof name === "string" && !/\p{Cc}/u.test(name) ? name.trim() : "";
}

/** What Google's answer may do with the account that has this email. */
function decide(
  email: string,
  user: AccountWithHistory | null
): "sign-in" | "confirm" | "refuse" {
  if (!user) return "confirm";
  // For other addresses, Google only knows who owned them at some time.
  if (user.role === "SUPER_ADMIN" && !email.endsWith("@gmail.com")) return "refuse";
  if (user.isActive) return "sign-in";
  return canVerifyEmail(user) ? "confirm" : "refuse";
}

/**
 * Reads Google's answer without changing anything. Null means: do not sign in.
 * Without an account, the person must confirm their age first.
 */
export async function checkGoogleSignIn(
  answer: GoogleAnswer
): Promise<{ account: User } | { account: null; identity: GoogleIdentity } | null> {
  const email = verifiedEmail(answer);
  if (!email) return null;
  const account = await prisma.user.findUnique({
    where: { email },
    include: OPENED_BEFORE,
  });

  switch (decide(email, account)) {
    case "sign-in":
      return account && { account };
    case "confirm":
      // Browsers drop cookies over 4 KB, so an endless name must not get there.
      return {
        account: null,
        identity: { email, name: usableName(answer.user.name).slice(0, 200) },
      };
    case "refuse":
      return null;
  }
}

/** Everything is saved together, or nothing is. */
function openAccount({ email, name }: GoogleIdentity, ageConsent: AgeConsent) {
  return withLockedUser({ email }, async (tx, user): Promise<User | null> => {
    // Checked again: it may have changed since Google's answer.
    if (decide(email, user) !== "confirm") return null;

    if (!user) {
      const created = await tx.user.create({
        data: { email, name, password: "", isActive: true, authProvider: "GOOGLE" },
      });
      await saveAgeAcceptance(tx, created.id, ageConsent);
      return created;
    }

    // Anyone may have registered this email. Nothing they chose may stay:
    // without the password, their registration cookie is useless too.
    await tx.emailVerification.deleteMany({ where: { email } });
    await saveAgeAcceptance(tx, user.id, ageConsent);
    return tx.user.update({
      where: { id: user.id },
      data: {
        isActive: true,
        authProvider: "GOOGLE",
        password: "",
        ...(name && { name }),
      },
    });
  });
}

/**
 * Creates or takes over the account of a person who has confirmed their age.
 * Null means that it is no longer new or unverified.
 */
export async function openGoogleAccount(identity: GoogleIdentity, ageConsent: AgeConsent) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await openAccount(identity, ageConsent);
    } catch (error) {
      // An account that does not exist yet cannot be locked. If another request
      // creates it first, the unique email stops us, and we look at that account.
      const createdMeanwhile =
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002";
      if (!createdMeanwhile || attempt === 3) throw error;
    }
  }
}
