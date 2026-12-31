import { hasLocale } from "next-intl";
import { NextResponse } from "next/server";
import { routing } from "@/i18n/routing";
import { checkAccount, hasEndSessionProof, isRevoked } from "@/lib/account-access";
import { withSafeErrors } from "@/lib/safe-log";
import { clearSessionCookie } from "@/lib/session-cookie";

// The address contains the proof, and the answer may remove a cookie.
const headers = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
};

/**
 * Pages cannot change cookies, so a protected page sends a session here once its
 * account is missing, inactive or has another role. Two things must be true
 * before the cookie is removed: the link was made by this server for exactly
 * this session, and the database confirms that the session is revoked.
 *
 * Without the proof nothing happens. The person still cannot get stuck: the next
 * protected page makes a link with a valid proof.
 */
export const GET = withSafeErrors("END_REVOKED_SESSION_ERROR", async (req: Request) => {
  const url = new URL(req.url);
  const requested = url.searchParams.get("locale");
  const locale = hasLocale(routing.locales, requested)
    ? requested
    : routing.defaultLocale;
  const goTo = (path: string) =>
    NextResponse.redirect(new URL(`/${locale}${path}`, url), { headers });

  if (!(await hasEndSessionProof(url.searchParams.get("proof")))) return goTo("/login");

  const account = await checkAccount();
  if (account.status === "unavailable") {
    // Back to the protected page, which offers to try again.
    return goTo(account.session?.role === "SUPER_ADMIN" ? "/admin" : "/dashboard");
  }

  const response = goTo("/login");
  if (isRevoked(account)) clearSessionCookie(response.cookies);
  return response;
});
