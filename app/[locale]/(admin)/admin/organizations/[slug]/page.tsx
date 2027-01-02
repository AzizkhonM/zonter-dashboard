import { requireAdmin, type ProtectedPageProps } from "@/lib/page-auth";
import OrganizationDetailsClient from "./OrganizationDetailsClient";

export default async function OrganizationDetailsPage({ params }: ProtectedPageProps) {
  await requireAdmin(params);

  return <OrganizationDetailsClient />;
}
