import { requireAdmin, type ProtectedPageProps } from "@/lib/page-auth";

export default async function AdminPage({ params }: ProtectedPageProps) {
  await requireAdmin(params);

  return <h1 className="text-2xl font-semibold text-white">Admin</h1>;
}
