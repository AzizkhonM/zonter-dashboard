import type { ReactNode } from "react";
import { requireSession, type ProtectedPageProps } from "@/lib/page-auth";
import DashboardShell from "./DashboardShell";

export default async function DashboardLayout({
  children,
  params,
}: ProtectedPageProps & { children: ReactNode }) {
  // Redirects before the menu is drawn. The pages still check for themselves,
  // because the browser can ask Next.js for a page without its layouts.
  await requireSession(params);

  return <DashboardShell>{children}</DashboardShell>;
}
