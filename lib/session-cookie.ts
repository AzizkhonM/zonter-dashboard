import type { NextResponse } from "next/server";

/** Fits the cookies of a response and of cookies() from next/headers. */
export type CookieWriter = Pick<NextResponse["cookies"], "set">;

const NAME = "token";

const attributes = () => ({
  httpOnly: true,
  // Only `next dev` may use plain HTTP. Any other or missing value is Secure.
  secure: process.env.NODE_ENV !== "development",
  sameSite: "lax" as const,
  path: "/",
});

/**
 * Signs the browser in. There is no expiry on purpose: the cookie ends with the
 * browser session, and the token inside it after seven days at the latest.
 */
export function setSessionCookie(cookies: CookieWriter, token: string) {
  cookies.set(NAME, token, attributes());
}

/** Signs the browser out. */
export function clearSessionCookie(cookies: CookieWriter) {
  cookies.set(NAME, "", { ...attributes(), expires: new Date(0) });
}

/** A Google sign-in that still needs the age confirmation. It is never a login. */
export const PENDING_GOOGLE_COOKIE = "pending_google";

export function setPendingGoogleCookie(
  cookies: CookieWriter,
  token: string,
  maxAge: number
) {
  // The confirmation page reads it too, so it cannot be limited to the API.
  cookies.set(PENDING_GOOGLE_COOKIE, token, { ...attributes(), maxAge });
}

export function clearPendingGoogleCookie(cookies: CookieWriter) {
  cookies.set(PENDING_GOOGLE_COOKIE, "", { ...attributes(), expires: new Date(0) });
}

/** Shows which browser started a registration. It is never a login. */
export const PENDING_REGISTRATION_COOKIE = "pending_registration";

export function setPendingRegistrationCookie(
  cookies: CookieWriter,
  token: string,
  maxAge: number
) {
  cookies.set(PENDING_REGISTRATION_COOKIE, token, {
    ...attributes(),
    path: "/api/auth", // Only the sign-in routes need it.
    maxAge,
  });
}
