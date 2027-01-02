import { hasLocale } from "next-intl";
import { NextResponse } from "next/server";
import { routing } from "@/i18n/routing";
import { normalizeEmail } from "@/lib/account-rules";
import {
  canVerifyEmail,
  checkCode,
  withLockedUser,
} from "@/lib/email-verification";
import { signToken } from "@/lib/jwt";
import {
  invalidRequest,
  readRegistration,
  readTextFields,
  registrationExpired,
} from "@/lib/pending-registration";
import { readAgeConsent, saveAgeAcceptance } from "@/lib/policy-acceptance";
import { setSessionCookie } from "@/lib/session-cookie";
import { withSafeErrors } from "@/lib/safe-log";

const refuse = (error: string, status = 400) =>
  NextResponse.json({ error }, { status });

export const POST = withSafeErrors("VERIFY_ERROR", async (req: Request) => {
  const body = await readTextFields(req, ["email", "code"], ["locale"]);
  if (body instanceof Response) return body;
  const { code, locale, ageConfirmed } = body;
  const email = normalizeEmail(body.email);
  if (locale !== undefined && !hasLocale(routing.locales, locale)) {
    return invalidRequest();
  }

  const registration = await readRegistration();
  if (!registration) return registrationExpired();

  // The code page asks if the registration has no consent, for example after a
  // login. An answer given there counts, whatever it is.
  const ageConsent =
    ageConfirmed === undefined
      ? registration.ageConsent
      : readAgeConsent(ageConfirmed, locale);

  const result = await withLockedUser(
    { id: registration.userId },
    async (tx, account) => {
      if (
        !canVerifyEmail(account) ||
        account.email !== email ||
        !registration.isFor(account)
      ) {
        return { status: "registration_expired" } as const;
      }

      // Before the code, so that it stays valid and no attempt is counted.
      if (!ageConsent) return { status: "age_confirmation_required" } as const;

      const check = await checkCode(tx, account, code);
      if (check.status !== "correct") return check;

      // Together with the activation: neither can be saved without the other.
      await saveAgeAcceptance(tx, account.id, ageConsent);
      const user = await tx.user.update({
        where: { id: account.id, isActive: false },
        data: { isActive: true },
      });
      // All of them: an older code must not work after the newest is used.
      await tx.emailVerification.deleteMany({ where: { email: account.email } });
      return { status: "verified", user } as const;
    }
  );

  switch (result.status) {
    case "registration_expired":
      return registrationExpired();
    case "age_confirmation_required":
      return refuse("AGE_CONFIRMATION_REQUIRED");
    case "missing":
      return refuse("NO_VERIFICATION_FOUND");
    case "blocked":
      return refuse("TOO_MANY_ATTEMPTS", 429);
    case "expired":
      return refuse("CODE_EXPIRED");
    case "wrong":
      return refuse("INVALID_CODE");
    case "now_blocked":
      return NextResponse.json(
        {
          error: "TOO_MANY_ATTEMPTS",
          code: "TOO_MANY_ATTEMPTS",
          blockedUntil: result.blockedUntil,
        },
        { status: 429 }
      );
  }

  const { user } = result;
  const token = await signToken({
    userId: user.id,
    role: user.role,
  });

  const res = NextResponse.json({ success: true });

  setSessionCookie(res.cookies, token);
  // The registration cookie stays: by the time this answer arrives, it may
  // belong to a newer registration. For this account it no longer works.

  return res;
});
