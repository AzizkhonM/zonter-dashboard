import NextAuth from "next-auth";
import Google from "next-auth/providers/google";
import { hasLocale } from "next-intl";
import { routing } from "@/i18n/routing";
import { findGoogleAccount } from "@/lib/google-sign-in";
import { signToken } from "@/lib/jwt";
import { setSessionCookie } from "@/lib/session-cookie";
import { cookies } from "next/headers";
import { notifyTelegram } from "@/lib/telegram";
import { logError } from "@/lib/safe-log";

/**
 * Adds the language of the page where the sign-in began. Auth.js keeps that
 * address in this cookie. Only a known language is taken from it.
 */
async function withLanguage(path: string) {
  const store = await cookies();
  const cookie =
    store.get("__Secure-authjs.callback-url") ?? store.get("authjs.callback-url");
  let locale: string | undefined;
  try {
    // The base only makes a path without a host readable.
    const { pathname } = new URL(cookie?.value ?? "/", "http://localhost");
    locale = pathname.split("/")[1];
  } catch {}
  return hasLocale(routing.locales, locale) && locale !== routing.defaultLocale
    ? `/${locale}${path}`
    : path;
}

/** The full address if it is on our own site, otherwise null. */
function ownAddress(url: string, baseUrl: string) {
  if (url.includes("\\")) return null; // Browsers read it as a slash.
  try {
    const target = url.startsWith("/") ? new URL(url, baseUrl) : new URL(url);
    const own = new URL(baseUrl);
    return target.protocol === own.protocol &&
      target.host === own.host && // Includes the port.
      !target.username &&
      !target.password &&
      !target.pathname.startsWith("//")
      ? target.href
      : null;
  } catch {
    return null;
  }
}

export const { handlers, signIn, signOut, auth } = NextAuth({
  providers: [
    Google({
      clientId: process.env.GOOGLE_CLIENT_ID!,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET!,
    }),
  ],

  // The default logger prints full error messages and provider details.
  logger: {
    error: (error) => logError("AUTHJS_ERROR", error),
  },

  callbacks: {
    async signIn(answer) {
      const dbUser = await findGoogleAccount(answer);
      if (!dbUser) return false;

      const token = await signToken({
        userId: dbUser.id,
        role: dbUser.role,
      });

      setSessionCookie(await cookies(), token);

      notifyTelegram(
        `🔐 <b>User logged in</b>\n\n` +
          `👤 <b>Name:</b> ${dbUser.name ?? "Unknown"}\n` +
          `📧 <b>Email:</b> ${dbUser.email}\n` +
          `🆔 <b>User ID:</b> <code>${dbUser.id}</code>\n` +
          `🔑 <b>Provider:</b> Google`
      );

      return withLanguage(
        dbUser.role === "SUPER_ADMIN" ? "/admin" : "/dashboard"
      );
    },

    async redirect({ url, baseUrl }) {
      return ownAddress(url, baseUrl) ?? `${baseUrl}/dashboard`;
    },
  },
});
