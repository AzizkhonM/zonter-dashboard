import type { ReactNode } from "react";
import { useTranslations } from "next-intl";

const MODEL_URL =
  "https://sketchfab.com/3d-models/c4-bomb-cs2-c949973ab2b5447bbd5f9ec6b6f6322e";
const LICENSE_URL = "https://creativecommons.org/licenses/by/4.0/";

/**
 * Credit for public/c4_bomb.glb, shown below the 3D scene. The model's license
 * requires it: keep it visible for as long as the model is used.
 */
export default function ModelCredit() {
  const t = useTranslations("Landing.lifecycle");

  const linkTo = (href: string) =>
    function CreditLink(text: ReactNode) {
      return (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className="rounded-sm underline underline-offset-2 transition-colors hover:text-[#f3f4f6] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#f97316]"
        >
          {text}
          <span className="sr-only"> ({t("newTab")})</span>
        </a>
      );
    };

  return (
    <p className="bg-[#09090b] px-6 py-4 text-center text-xs leading-5 text-[#9ca3af]">
      {t.rich("modelCredit", {
        model: linkTo(MODEL_URL),
        license: linkTo(LICENSE_URL),
      })}
    </p>
  );
}
