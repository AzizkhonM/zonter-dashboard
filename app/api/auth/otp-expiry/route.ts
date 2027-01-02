import { normalizeEmail } from "@/lib/account-rules";
import {
  canVerifyEmail,
  findNewestCode,
  withLockedUser,
} from "@/lib/email-verification";
import {
  readRegistration,
  readTextFields,
  registrationExpired,
} from "@/lib/pending-registration";
import { logError } from "@/lib/safe-log";
import { NextResponse } from "next/server";

export async function POST(req: Request) {
  try {
    const body = await readTextFields(req, ["email"]);
    if (body instanceof Response) return body;
    const email = normalizeEmail(body.email);

    const registration = await readRegistration();
    const result =
      registration &&
      (await withLockedUser({ id: registration.userId }, async (tx, account) =>
        canVerifyEmail(account) &&
        account.email === email &&
        registration.isFor(account)
          ? {
              record: await findNewestCode(tx, account.email),
              // The page then shows the checkbox before the code expires.
              ageConfirmationRequired: !registration.ageConsent,
            }
          : null
      ));

    if (!result) return registrationExpired();

    const { record, ageConfirmationRequired } = result;
    if (!record) {
      return NextResponse.json(
        { error: "NO_VERIFICATION_FOUND" },
        { status: 400 }
      );
    }

    return NextResponse.json({
      expiresAt: record.expiresAt,
      blockedUntil: record.blockedUntil, // ← SHU KERAK!
      ageConfirmationRequired,
    });
  } catch (err) {
    logError("OTP_EXPIRY_ERROR", err);
    return NextResponse.json(
      { error: "SERVER_ERROR" },
      { status: 500 }
    );
  }
}