import { Prisma, type User } from "@prisma/client";
import type { Account, Profile, User as GoogleUser } from "next-auth";
import { isValidEmail } from "@/lib/account-rules";
import { canVerifyEmail, withLockedUser } from "@/lib/email-verification";

type GoogleAnswer = {
  user: GoogleUser;
  account?: Account | null;
  profile?: Profile;
};

/** The email, if Google itself says that it belongs to this person. */
function verifiedEmail({ user, account, profile }: GoogleAnswer) {
  // Only the value true counts: not the text "true" and not a missing claim.
  if (account?.provider !== "google" || profile?.email_verified !== true) {
    return null;
  }
  const { email } = user;
  return typeof email === "string" && isValidEmail(email) ? email : null;
}

function usableName(name: unknown) {
  return typeof name === "string" && !/\p{Cc}/u.test(name) ? name.trim() : "";
}

/** Finds, activates or creates the account. Null means: do not sign in. */
function openAccount(email: string, name: string) {
  return withLockedUser({ email }, async (tx, user): Promise<User | null> => {
    if (!user) {
      return tx.user.create({
        data: { email, name, password: "", isActive: true, authProvider: "GOOGLE" },
      });
    }

    // For other addresses, Google only knows who owned them at some time.
    if (user.role === "SUPER_ADMIN" && !email.endsWith("@gmail.com")) return null;
    if (user.isActive) return user;
    if (!canVerifyEmail(user)) return null;

    // Anyone may have registered this email. Nothing they chose may stay:
    // without the password, their registration cookie is useless too.
    await tx.emailVerification.deleteMany({ where: { email } });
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

/** Returns the account to sign in to, or null if Google's answer is not enough. */
export async function findGoogleAccount(answer: GoogleAnswer) {
  const email = verifiedEmail(answer);
  if (!email) return null;
  const name = usableName(answer.user.name);

  for (let attempt = 1; ; attempt++) {
    try {
      return await openAccount(email, name);
    } catch (error) {
      // An account that does not exist yet cannot be locked. If another request
      // creates it first, the unique email stops us, and we use that account.
      const createdMeanwhile =
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002";
      if (!createdMeanwhile || attempt === 3) throw error;
    }
  }
}
