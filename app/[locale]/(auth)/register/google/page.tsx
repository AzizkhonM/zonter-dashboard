import { hasLocale } from "next-intl";
import { redirect } from "next/navigation";
import GoogleConfirmation from "@/components/auth/GoogleConfirmation";
import { routing } from "@/i18n/routing";
import { readGoogleSignIn } from "@/lib/pending-google";

type Props = { params: Promise<{ locale: string }> };

/** Google sends new people here. They have no account until they confirm. */
export default async function GoogleConfirmationPage({ params }: Props) {
  const { locale } = await params;
  const google = await readGoogleSignIn();
  if (!google) {
    const known = hasLocale(routing.locales, locale);
    redirect(`/${known ? locale : routing.defaultLocale}/login`);
  }

  // The key clears the checkbox if another Google account is chosen.
  return <GoogleConfirmation key={google.id} id={google.id} email={google.email} />;
}
