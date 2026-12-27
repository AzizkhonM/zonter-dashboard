import { hasLocale } from "next-intl";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { routing } from "@/i18n/routing";
import { verifyToken } from "@/lib/jwt";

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
  const session = await getSession();
  return session?.role === "SUPER_ADMIN" ? session : redirectToLogin(params);
}
