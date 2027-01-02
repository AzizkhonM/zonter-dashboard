import { normalizeEmail } from "@/lib/account-rules";

/**
 * What the browser remembers about an unfinished registration. All tabs share
 * it, so it only keeps their pages in step. The server never relies on it.
 */
type Registration = { email: string; name: string; locale: string };

/**
 * The ID is saved first and names the email. Another tab can therefore see
 * whose registration this is before the rest has been saved.
 */
export function savePendingRegistration({ name, locale, ...registration }: Registration) {
  const email = normalizeEmail(registration.email);
  localStorage.setItem("pendingId", `${email}:${Math.random()}`);
  localStorage.setItem("pendingEmail", email);
  localStorage.setItem("pendingName", name);
  localStorage.setItem("pendingLocale", locale);
}

export function clearPendingRegistration() {
  localStorage.removeItem("pendingId");
  localStorage.removeItem("pendingEmail");
  localStorage.removeItem("pendingName");
  localStorage.removeItem("pendingLocale");
}

/**
 * Forgets the registration of an email that is now verified. `pendingId` is
 * the saved one from when the code was sent to the server. By now another tab
 * may have registered a different email, which must stay.
 */
export function finishPendingRegistration(
  email: string,
  pendingId: string | null
) {
  const currentId = localStorage.getItem("pendingId");
  const sameEmail =
    currentId !== null &&
    normalizeEmail(currentId).startsWith(`${normalizeEmail(email)}:`);
  if (currentId === pendingId || sameEmail) {
    clearPendingRegistration();
  }
}
