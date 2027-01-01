import { hasLocale } from "next-intl";
import { NextResponse } from "next/server";
import { routing } from "@/i18n/routing";
import { ageConfirmationFor, checkAccount, REFUSALS, whyRevoked } from "@/lib/account-access";
import { unexpectedError } from "@/lib/database-error";
import { withLockedUser } from "@/lib/email-verification";
import { invalidRequest, readTextFields, sameDigest } from "@/lib/pending-registration";
import { AGE_POLICY, readAgeConsent, saveAgeAcceptance } from "@/lib/policy-acceptance";
import { logError } from "@/lib/safe-log";
import { isFromAnotherSite } from "@/lib/same-origin";

const refuse = ({ error, status }: { error: string; status: number }) =>
  NextResponse.json({ error }, { status });

/** The signed-in person confirms their age. The session stays as it is. */
export async function POST(req: Request) {
  try {
    if (isFromAnotherSite(req)) return refuse({ error: "FORBIDDEN", status: 403 });

    // The one route that an account may use without a confirmation. An account
    // that has one may ask again, for example after an answer was lost.
    const account = await checkAccount();
    if (account.status !== "active" && account.status !== "age-unconfirmed") {
      return refuse(REFUSALS[account.status]);
    }
    const { session } = account;

    const body = await readTextFields(req, ["confirmation", "version", "locale"]);
    if (body instanceof Response) return body;
    const { confirmation, version, locale, ageConfirmed } = body;
    if (!hasLocale(routing.locales, locale)) return invalidRequest();

    // Somebody else has signed in since this page was opened, in another tab.
    if (!sameDigest(confirmation, ageConfirmationFor(session.userId, version))) {
      return refuse({ error: "ACCOUNT_CHANGED", status: 409 });
    }
    // The page was opened before a new statement was published.
    if (version !== AGE_POLICY.version) return refuse({ error: "POLICY_CHANGED", status: 409 });

    const ageConsent = readAgeConsent(ageConfirmed, locale);
    if (!ageConsent) return refuse({ error: "AGE_CONFIRMATION_REQUIRED", status: 400 });

    const revoked = await withLockedUser({ id: session.userId }, async (tx, current) => {
      // Checked again: the account may have changed since the first check.
      const reason = whyRevoked(current, session);
      if (!reason) await saveAgeAcceptance(tx, session.userId, ageConsent);
      return reason;
    });
    if (revoked) return refuse(REFUSALS[revoked]);

    return NextResponse.json({ success: true });
  } catch (error) {
    logError("CONFIRM_AGE_ERROR", error);
    return refuse(unexpectedError(error));
  }
}
