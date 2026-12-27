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
    const { email } = body;

    const registration = await readRegistration();
    const result =
      registration &&
      (await withLockedUser({ id: registration.userId }, async (tx, account) =>
        canVerifyEmail(account) &&
        account.email === email &&
        registration.isFor(account)
          ? { record: await findNewestCode(tx, account.email) }
          : null
      ));

    if (!result) return registrationExpired();

    const { record } = result;
    if (!record) {
      return NextResponse.json(
        { error: "NO_VERIFICATION_FOUND" },
        { status: 400 }
      );
    }

    return NextResponse.json({
      expiresAt: record.expiresAt,
      blockedUntil: record.blockedUntil, // ← SHU KERAK!
    });
  } catch (err) {
    logError("OTP_EXPIRY_ERROR", err);
    return NextResponse.json(
      { error: "SERVER_ERROR" },
      { status: 500 }
    );
  }
}