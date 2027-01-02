import { requireAdmin, type ProtectedPageProps } from "@/lib/page-auth";
import OrganizationRequestsClient from "./OrganizationRequestsClient";

export default async function OrganizationRequestsPage({ params }: ProtectedPageProps) {
  await requireAdmin(params);

  return <OrganizationRequestsClient />;
}
