import { hasLocale } from "next-intl";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { NextResponse } from "next/server";
import { routing } from "@/i18n/routing";
import { verifyToken } from "@/lib/jwt";
import { prisma } from "@/lib/prisma";

type PageParams = Promise<{ locale: string }>;

export type ProtectedPageProps = { params: PageParams };

/** The signed-in person, or null without a valid cookie. */
export async function getSession() {
  const token = (await cookies()).get("token")?.value;
  if (!token) return null;

  try {
    return await verifyToken(token);
  } catch {
    return null;
  }
}

/**
 * The signed-in administrator, or null. The role in the cookie can be up to
 * seven days old, so the account itself decides on every request.
 */
export async function getAdmin() {
  const session = await getSession();
  if (session?.role !== "SUPER_ADMIN") return null;

  const account = await prisma.user.findUnique({
    where: { id: session.userId },
    select: { role: true, isActive: true },
  });
  return account?.role === "SUPER_ADMIN" && account.isActive ? session : null;
}

/** Every admin API route calls this first and returns the response, if any. */
export async function requireAdminApi() {
  const admin = await getAdmin();
  if (admin) return admin;

  const refuse = (error: string, status: number) =>
    NextResponse.json({ error }, { status });
  if (await getSession()) return refuse("FORBIDDEN", 403);
  return (await cookies()).get("token")?.value
    ? refuse("INVALID_TOKEN", 401)
    : refuse("UNAUTHORIZED", 401);
}

async function redirectToLogin(params: PageParams): Promise<never> {
  const { locale } = await params;
  const known = hasLocale(routing.locales, locale);
  redirect(`/${known ? locale : routing.defaultLocale}/login`);
}

/**
 * Every dashboard page calls this first. Layouts are not enough: the browser
 * can ask Next.js for a page without its layouts. The dashboard is only for
 * users: the login page sends an administrator on to the admin area.
 */
export async function requireSession(params: PageParams) {
  const session = await getSession();
  return session?.role === "USER" ? session : redirectToLogin(params);
}

/** Every admin page calls this first. */
export async function requireAdmin(params: PageParams) {
  const admin = await getAdmin();
  if (admin) return admin;

  if ((await getSession())?.role === "SUPER_ADMIN") {
    // The middleware only knows the cookie. It would send this person from the
    // login page back here forever, so the outdated cookie is removed first.
    const { locale } = await params;
    redirect(`/api/auth/end-revoked-session?locale=${encodeURIComponent(locale)}`);
  }
  return redirectToLogin(params);
}
