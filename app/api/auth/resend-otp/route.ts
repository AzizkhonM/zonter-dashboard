import { NextResponse } from "next/server";
import { normalizeEmail } from "@/lib/account-rules";
import { sendVerificationEmail } from "@/lib/email";
import {
  canVerifyEmail,
  requestCode,
  withLockedUser,
} from "@/lib/email-verification";
import {
  readRegistration,
  readTextFields,
  registrationExpired,
} from "@/lib/pending-registration";
import { logError } from "@/lib/safe-log";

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
          ? requestCode(tx, account)
          : null
      ));

    if (!result) return registrationExpired();
    if (result.status !== "issued") {
      const error =
        result.status === "limited" ? result.error : "existing_otp";
      return NextResponse.json({ error }, { status: 429 });
    }

    await sendVerificationEmail(email, result.code, "uz");

    return NextResponse.json({
      success: true,
      toast: "new_otp",
      expiresAt: result.expiresAt,
    });
  } catch (err) {
    logError("RESEND_OTP_ERROR", err);
    return NextResponse.json(
      { error: "SERVER_ERROR" },
      { status: 500 }
    );
  }
}
