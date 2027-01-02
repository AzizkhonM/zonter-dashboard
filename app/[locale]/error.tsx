"use client";

import { useTranslations } from "next-intl";
import "../globals.css";

/**
 * Shown when a page cannot be loaded, for example while the database is
 * unavailable. The session is not touched, so trying again is enough.
 */
export default function ErrorPage({ retry }: { retry: () => void }) {
  const t = useTranslations("common.errorPage");

  return (
    <main className="flex min-h-svh flex-col items-center justify-center gap-4 bg-[#09090b] p-6 text-center">
      <h1 className="text-2xl font-bold text-[#f3f4f6]">{t("title")}</h1>
      <p role="alert" className="max-w-md text-[#9ca3af]">
        {t("description")}
      </p>
      <button
        type="button"
        onClick={() => retry()}
        className="cursor-pointer rounded-[10px] bg-[#f97316] px-5 py-3 font-bold text-white hover:bg-[#fb923c]"
      >
        {t("retry")}
      </button>
    </main>
  );
}
