import { getLocale, getTranslations } from "next-intl/server";
import Link from "next/link";
import { connection } from "next/server";
import { routing } from "@/i18n/routing";
import "./globals.css";

/**
 * Shown for every address without a page. The language comes from the header
 * that the middleware sets. Next.js also prepares this on all other pages, so
 * keep it small and without database access.
 */
export default async function NotFound() {
  // A page made at build time cannot get the nonce of a request.
  await connection();

  const locale = await getLocale();
  const t = await getTranslations("common.notFound");

  return (
    <main className="flex min-h-svh flex-col items-center justify-center gap-4 bg-[#09090b] p-6 text-center">
      <p className="text-6xl font-bold text-[#f97316]">404</p>
      <h1 className="text-2xl font-bold text-[#f3f4f6]">{t("title")}</h1>
      <p className="max-w-md text-[#9ca3af]">{t("description")}</p>
      <Link
        href={locale === routing.defaultLocale ? "/" : `/${locale}`}
        className="rounded-[10px] bg-[#f97316] px-5 py-3 font-bold text-white hover:bg-[#fb923c]"
      >
        {t("home")}
      </Link>
    </main>
  );
}
