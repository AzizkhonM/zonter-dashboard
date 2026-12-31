import { requireAdmin, type ProtectedPageProps } from "@/lib/page-auth";
import SupportRequestsClient from "./SupportRequestsClient";

export default async function SupportRequestsPage({ params }: ProtectedPageProps) {
  await requireAdmin(params);

  return <SupportRequestsClient />;
}
