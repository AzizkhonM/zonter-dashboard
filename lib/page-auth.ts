import { hasLocale } from "next-intl";
import { redirect } from "next/navigation";
import { NextResponse } from "next/server";
import { routing } from "@/i18n/routing";
import {
  ageConfirmationFor,
  checkAccount,
  endSessionPath,
  isRevoked,
  REFUSALS,
  type AccountCheck,
} from "@/lib/account-access";
import type { JwtPayload } from "@/lib/jwt";
import { AGE_POLICY } from "@/lib/policy-acceptance";

type PageParams = Promise<{ locale: string }>;

const HOME = { USER: "/dashboard", SUPER_ADMIN: "/admin" } as const;

export type ProtectedPageProps = { params: PageParams };

/**
 * Only for page titles, which must stay general for everyone else. Null also
 * means that the database is unavailable, so this must never decide about access
 * or end a session. Use requireAdmin() or requireAdminApi() for that.
 */
export async function getAdmin() {
  const account = await checkAccount("SUPER_ADMIN");
  return account.status === "active" ? account.session : null;
}

/** Every admin API route calls this first and returns the response, if any. */
export async function requireAdminApi() {
  const account = await checkAccount("SUPER_ADMIN");
  if (account.status === "active") return account.session;

  // Administrators get the same answer for every kind of lost access.
  const { error, status } = REFUSALS[isRevoked(account) ? "wrong-role" : account.status];
  return NextResponse.json({ error }, { status });
}

/**
 * Every API route for signed-in people calls this first and returns the
 * response, if any. The extra fields are added to the body of a refusal.
 */
export async function requireAccountApi(extra: Record<string, unknown> = {}) {
  const account = await checkAccount();
  if (account.status === "active") return account.session;

  const { error, status } = REFUSALS[account.status];
  return NextResponse.json({ ...extra, error }, { status });
}

/** Sends a person to the page where they can continue. */
async function leavePage(account: AccountCheck, params: PageParams): Promise<never> {
  // The nearest error page offers to try again. The session stays as it is.
  if (account.status === "unavailable") throw new Error("SERVICE_UNAVAILABLE");

  const { locale } = await params;
  // The middleware only knows the cookie. It would send this person from the
  // login page back here forever, so the outdated cookie is removed first.
  if (isRevoked(account)) redirect(await endSessionPath(locale));

  const known = hasLocale(routing.locales, locale);
  const goTo = (path: string) =>
    redirect(`/${known ? locale : routing.defaultLocale}${path}`);
  if (account.status === "age-unconfirmed") return goTo("/confirm-age");
  if (account.status === "active") return goTo(HOME[account.session.role]);
  return goTo("/login");
}

async function requirePage(role: JwtPayload["role"], params: PageParams) {
  const account = await checkAccount(role);
  return account.status === "active" ? account.session : leavePage(account, params);
}

/**
 * Every dashboard page calls this first. Layouts are not enough: the browser
 * can ask Next.js for a page without its layouts. The dashboard is only for
 * users: the login page sends an administrator on to the admin area.
 */
export const requireSession = (params: PageParams) => requirePage("USER", params);

/** Every admin page calls this first. */
export const requireAdmin = (params: PageParams) => requirePage("SUPER_ADMIN", params);

/**
 * Only for the page that asks for the age. It is the one page for an account
 * that still has to confirm it, and everybody else is sent away from it.
 */
export async function requireUnconfirmedAccount(params: PageParams) {
  const account = await checkAccount();
  if (account.status !== "age-unconfirmed") return leavePage(account, params);

  const { userId, role } = account.session;
  return {
    email: account.email,
    home: HOME[role],
    confirmation: ageConfirmationFor(userId, AGE_POLICY.version),
  };
}
