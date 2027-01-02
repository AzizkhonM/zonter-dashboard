import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import ConfirmAge from "@/components/auth/ConfirmAge";
import { requireUnconfirmedAccount, type ProtectedPageProps } from "@/lib/page-auth";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("Auth");

  return { title: `${t("confirmAge.title")} | Zonter` };
}

/** Every protected page sends people here who have not confirmed their age. */
export default async function ConfirmAgePage({ params }: ProtectedPageProps) {
  const account = await requireUnconfirmedAccount(params);

  // The key clears the checkbox if another account has signed in meanwhile.
  return <ConfirmAge key={account.confirmation} {...account} />;
}
