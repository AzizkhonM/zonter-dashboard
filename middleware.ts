import createMiddleware from "next-intl/middleware";
import { NextRequest, NextResponse } from "next/server";
import { buildCsp, createNonce, CSP_REPORT_ONLY, isCspReportOnly } from "@/lib/csp";
import { verifyToken } from "@/lib/jwt";
import { logError } from "@/lib/safe-log";
import { clearSessionCookie } from "@/lib/session-cookie";

const intlMiddleware = createMiddleware({
  locales: ["uz", "en", "ru"],
  defaultLocale: "uz",
  localePrefix: "as-needed",
  localeDetection: false,
});

const LOCALE_PREFIX = /^\/(uz|en|ru)(?=\/|$)/i;

/** Decodes one part of a path, even if it was encoded several times. */
function decodeSegment(segment: string) {
  let value = segment;
  try {
    // The limit keeps a hostile address from costing much time.
    for (let i = 0; i < 5 && value.includes("%"); i++) {
      // next-intl drops these characters, which could complete a new "%61".
      value = decodeURIComponent(value).replace(/[\t\n\r]/g, "");
    }
  } catch {
    // Not valid encoding, or nothing left to decode: keep what we have.
  }
  return value;
}

/**
 * The path as it may look once next-intl and Next.js have decoded and cleaned
 * it, so that "/%61dmin" is protected like "/admin". Only for access checks:
 * the request itself is passed on unchanged.
 */
function pathForAccessCheck(pathname: string) {
  return pathname
    .split("/")
    .map(decodeSegment)
    .join("/")
    .replace(/[\\/]+/g, "/");
}

/**
 * Does the browser open an HTML page? Next.js also loads page data (RSC) from
 * the same addresses with fetch. Anything unclear counts as not HTML.
 */
function asksForHtml({ headers }: NextRequest) {
  const accept = headers.get("accept")?.toLowerCase() ?? "";
  // Next.js removes the RSC header before the middleware, so the checks below
  // must recognize page data without it too.
  if (headers.has("rsc") || accept.includes("text/x-component")) return false;

  // Older browsers do not send Sec-Fetch-Dest.
  const destination = headers.get("sec-fetch-dest");
  return destination ? destination === "document" : accept.includes("text/html");
}

/**
 * Answers with the page in its language. On Vercel Preview it also adds the
 * Report-Only policy. Next.js takes the nonce for its scripts from the request,
 * the browser gets the policy from the response, so both need the same one.
 */
function localizedPage(req: NextRequest) {
  if (!isCspReportOnly() || !asksForHtml(req)) return intlMiddleware(req);

  const policy = buildCsp(createNonce());
  const headers = new Headers(req.headers);
  // Next.js would look for the nonce here first.
  headers.delete("Content-Security-Policy");
  headers.set(CSP_REPORT_ONLY, policy);

  // next-intl passes these request headers on to the page.
  const response = intlMiddleware(new NextRequest(req, { headers }));
  const isRedirect = response.headers.has("location");
  if (!isRedirect) response.headers.set(CSP_REPORT_ONLY, policy);
  return response;
}

export default async function middleware(req: NextRequest) {
  const token = req.cookies.get("token")?.value;

  const pathname = pathForAccessCheck(req.nextUrl.pathname);

  // Locale'ni olib tashlaymiz
  const pathnameWithoutLocale = pathname.replace(LOCALE_PREFIX, "");

  const isAuthRoute =
    pathnameWithoutLocale.startsWith("/login") ||
    pathnameWithoutLocale.startsWith("/register");

  const isDashboardRoute = pathnameWithoutLocale.startsWith("/dashboard");

  const isAdminRoute = pathnameWithoutLocale.startsWith("/admin");

  // Hozirgi locale
  const locale = LOCALE_PREFIX.exec(pathname)?.[1].toLowerCase() ?? "uz";

  let role: string | null = null;

  // Token mavjud bo'lsa, role'ni tekshiramiz
  if (token) {
    try {
      role = (await verifyToken(token)).role;
    } catch (error) {
      logError("TOKEN_VERIFICATION_FAILED", error);

      // A bad cookie means "not logged in": public pages stay open.
      const response =
        isDashboardRoute || isAdminRoute
          ? NextResponse.redirect(new URL(`/${locale}/login`, req.url))
          : localizedPage(req);
      clearSessionCookie(response.cookies);
      return response;
    }
  }

  // ==========================================
  // 1. USER → /ADMIN GA KIRA OLMAYDI
  // ==========================================

  if (role === "USER" && isAdminRoute) {
    return NextResponse.redirect(new URL(`/${locale}/dashboard`, req.url));
  }

  // ==========================================
  // 2. SUPER_ADMIN → /DASHBOARD GA KIRMAYDI
  // ==========================================

  if (role === "SUPER_ADMIN" && isDashboardRoute) {
    return NextResponse.redirect(new URL(`/${locale}/admin`, req.url));
  }

  // ==========================================
  // USER ROUTE PROTECTION
  // ==========================================

  if (isDashboardRoute && role !== "USER") {
    return NextResponse.redirect(new URL(`/${locale}/login`, req.url));
  }

  if (isAdminRoute && role !== "SUPER_ADMIN") {
    return NextResponse.redirect(new URL(`/${locale}/login`, req.url));
  }

  // ==========================================
  // 3. LOGIN QILMAGAN USER
  // ==========================================

  if (!token) {
    if (isDashboardRoute || isAdminRoute) {
      return NextResponse.redirect(new URL(`/${locale}/login`, req.url));
    }

    return localizedPage(req);
  }

  // ==========================================
  // 4. LOGIN/REGISTER GA LOGIN QILGAN USER
  //    QAYTA KIRSA
  // ==========================================

  if (isAuthRoute) {
    if (role === "SUPER_ADMIN") {
      return NextResponse.redirect(new URL(`/${locale}/admin`, req.url));
    }

    return NextResponse.redirect(new URL(`/${locale}/dashboard`, req.url));
  }

  return localizedPage(req);
}

export const config = {
  // Skips only the API, Next.js's own files and the files in public/: those at
  // the top level, in images/ and in fonts/. Add new public/ subfolders here.
  matcher: ["/((?!api(?:/|$)|_next/static/|_next/image$|(?:images/|fonts/)?[^/]+\\.[^/]+$).*)"],
};