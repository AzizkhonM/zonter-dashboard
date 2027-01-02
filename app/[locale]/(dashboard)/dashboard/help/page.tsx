import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { requireSession, type ProtectedPageProps } from "@/lib/page-auth";
import HelpClient from "./HelpClient";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("Dashboard");

  return {
    title: `${t("help.title")} | Zonter`,
    description: t("help.description"),
  };
}

export default async function HelpPage({ params }: ProtectedPageProps) {
  await requireSession(params);

  return <HelpClient />;
}
