import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { requireSession, type ProtectedPageProps } from "@/lib/page-auth";
import CreateOrganizationClient from "./CreateOrganizationClient";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("Dashboard");

  return {
    title: `${t("organization.create")} | Zonter`,
    description: t("organization.create"),
  };
}

export default async function CreateOrganizationPage({ params }: ProtectedPageProps) {
  await requireSession(params);

  return <CreateOrganizationClient />;
}