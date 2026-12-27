import type { NextResponse } from "next/server";

/** Fits the cookies of a response and of cookies() from next/headers. */
type CookieWriter = Pick<NextResponse["cookies"], "set">;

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
