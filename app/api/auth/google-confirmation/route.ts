import { hasLocale } from "next-intl";
import { NextResponse } from "next/server";
import { routing } from "@/i18n/routing";
import { openGoogleAccount } from "@/lib/google-sign-in";
import { signToken } from "@/lib/jwt";
import { readGoogleSignIn } from "@/lib/pending-google";
import { invalidRequest, readTextFields } from "@/lib/pending-registration";
import { AGE_POLICY, readAgeConsent } from "@/lib/policy-acceptance";
import { withSafeErrors } from "@/lib/safe-log";
import { clearPendingGoogleCookie, setSessionCookie } from "@/lib/session-cookie";

const refuse = (error: string, status: number) =>
  NextResponse.json({ error }, { status });

/** Other websites must not answer for the visitor. Only browsers send this header. */
function isFromAnotherSite(req: Request) {
  const site = req.headers.get("sec-fetch-site");
  return site !== null && site !== "same-origin";
}

/** The person confirms their age, and only now gets an account and a session. */
export const POST = withSafeErrors("GOOGLE_CONFIRMATION_ERROR", async (req: Request) => {
  if (isFromAnotherSite(req)) return refuse("FORBIDDEN", 403);

  const body = await readTextFields(req, ["confirmation", "version", "locale"]);
  if (body instanceof Response) return body;
  const { confirmation, version, locale, ageConfirmed } = body;
  if (!hasLocale(routing.locales, locale)) return invalidRequest();

  const google = await readGoogleSignIn();
  // Another id means that the page shows somebody else's email.
  if (!google || google.id !== confirmation) return refuse("GOOGLE_SESSION_EXPIRED", 401);
  // The page was opened before a new statement was published.
  if (version !== AGE_POLICY.version) return refuse("POLICY_CHANGED", 409);

  const ageConsent = readAgeConsent(ageConfirmed, locale);
  if (!ageConsent) return refuse("AGE_CONFIRMATION_REQUIRED", 400);

  const user = await openGoogleAccount(google, ageConsent);
  if (!user) {
    // Somebody has activated the account meanwhile. Only Google's own answer
    // opens an active account, never this cookie.
    const res = refuse("GOOGLE_SIGN_IN_AGAIN", 409);
    clearPendingGoogleCookie(res.cookies);
    return res;
  }

  const token = await signToken({ userId: user.id, role: user.role });
  const res = NextResponse.json({ success: true });
  setSessionCookie(res.cookies, token);
  clearPendingGoogleCookie(res.cookies);
  return res;
});

/** The person does not continue. Nothing was saved, so only the cookie goes. */
export async function DELETE(req: Request) {
  if (isFromAnotherSite(req)) return refuse("FORBIDDEN", 403);

  const res = NextResponse.json({ success: true });
  clearPendingGoogleCookie(res.cookies);
  return res;
}
