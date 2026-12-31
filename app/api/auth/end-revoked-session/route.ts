import { hasLocale } from "next-intl";
import { NextResponse } from "next/server";
import { routing } from "@/i18n/routing";
import { getAdmin, getSession } from "@/lib/page-auth";
import { withSafeErrors } from "@/lib/safe-log";
import { clearSessionCookie } from "@/lib/session-cookie";

/**
 * Pages cannot change cookies, so requireAdmin() sends a former administrator
 * here. Only an outdated administrator cookie is removed: a link to this address
 * on another website cannot sign anybody else out.
 */
export const GET = withSafeErrors("END_REVOKED_SESSION_ERROR", async (req: Request) => {
  const url = new URL(req.url);
  const requested = url.searchParams.get("locale");
  const locale = hasLocale(routing.locales, requested)
    ? requested
    : routing.defaultLocale;
  const response = NextResponse.redirect(new URL(`/${locale}/login`, url));

  const session = await getSession();
  if (session?.role === "SUPER_ADMIN" && !(await getAdmin())) {
    clearSessionCookie(response.cookies);
  }
  return response;
});
