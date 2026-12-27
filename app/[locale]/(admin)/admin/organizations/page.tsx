import { requireAdmin, type ProtectedPageProps } from "@/lib/page-auth";
import OrganizationsClient from "./OrganizationsClient";

export default async function OrganizationsPage({ params }: ProtectedPageProps) {
  await requireAdmin(params);

  return <OrganizationsClient />;
}
