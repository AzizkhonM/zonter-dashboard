import type { Locale, Prisma } from "@prisma/client";
import { hasLocale } from "next-intl";
import { routing } from "@/i18n/routing";

type Language = (typeof routing.locales)[number];

/**
 * The published 18+ statement. It is the person's own statement, not a verified
 * age. Saved acceptances refer to this version, so never change a published
 * text: change the version together with it. Everyone is then asked again.
 */
export const AGE_POLICY = {
  version: "1",
  statement: {
    uz: "Men 18 yoshga to‘lganimni tasdiqlayman.",
    en: "I confirm that I am at least 18 years old.",
    ru: "Я подтверждаю, что мне исполнилось 18 лет.",
  } satisfies Record<Language, string>,
} as const;

const SAVED_LANGUAGE = { uz: "UZ", en: "EN", ru: "RU" } as const satisfies Record<Language, Locale>;

export type AgeConsent = { version: string; locale: Language };

/** The consent given in a request, or null. Only the value true counts. */
export function readAgeConsent(ageConfirmed: unknown, locale: unknown): AgeConsent | null {
  return ageConfirmed === true && hasLocale(routing.locales, locale)
    ? { version: AGE_POLICY.version, locale }
    : null;
}

/** The consent kept in a signed token, or null if it is missing or outdated. */
export function restoreAgeConsent(value: unknown): AgeConsent | null {
  const { version, locale } = (value ?? {}) as Partial<Record<keyof AgeConsent, unknown>>;
  return version === AGE_POLICY.version ? readAgeConsent(true, locale) : null;
}

/**
 * Saves the acceptance. Call it in the transaction that activates the account.
 * The first record stays if there already is one. Skipping it matters: an error
 * about a duplicate would end the whole transaction.
 */
export async function saveAgeAcceptance(
  tx: Prisma.TransactionClient,
  userId: string,
  { version, locale }: AgeConsent
) {
  await tx.policyAcceptance.createMany({
    data: { userId, type: "AGE_18_PLUS", version, locale: SAVED_LANGUAGE[locale] },
    skipDuplicates: true,
  });
}
