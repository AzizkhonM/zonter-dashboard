import type { NextResponse } from "next/server";
import { POST as confirmation } from "@/app/api/auth/google-confirmation/route";
import { readGoogleSignIn } from "@/lib/pending-google";
import { AGE_POLICY } from "@/lib/policy-acceptance";
import { cookieJar } from "./doubles";
import { post } from "./helpers";

/** Keeps every cookie from a response, as the browser would. */
export function keepCookies<T extends Response>(response: T) {
  for (const { name, value, ...options } of (response as unknown as NextResponse).cookies.getAll()) {
    if (value) cookieJar.set(name, value, options as object);
    else cookieJar.values.delete(name);
  }
  return response;
}

/** What the confirmation page sends once the box is ticked. */
export async function confirmationBody(changes: object = {}) {
  return {
    confirmation: (await readGoogleSignIn())?.id ?? "nothing-is-waiting",
    version: AGE_POLICY.version as string,
    locale: "ru",
    ageConfirmed: true,
    ...changes,
  };
}

/** Confirms the age for the Google sign-in that waits in this browser. */
export const confirmAge = async (changes?: object) =>
  keepCookies(await confirmation(post(await confirmationBody(changes))));
