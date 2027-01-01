"use client";

import { useState, type FormEvent } from "react";
import { useLocale, useTranslations } from "next-intl";
import "@/app/globals.css";
import AgeConfirmation from "@/components/auth/AgeConfirmation";
import ConfirmationStyles from "@/components/auth/ConfirmationStyles";
import { useRouter } from "@/i18n/navigation";
import { AGE_POLICY } from "@/lib/policy-acceptance";

const ERRORS: Record<string, string> = {
  AGE_CONFIRMATION_REQUIRED: "AGE_CONFIRMATION_REQUIRED",
  POLICY_CHANGED: "POLICY_CHANGED",
  SERVICE_UNAVAILABLE: "SERVICE_UNAVAILABLE",
  ACCOUNT_CHANGED: "ACCOUNT_CHANGED",
  // The session has ended. Loading the page again leads to the right place.
  UNAUTHORIZED: "ACCOUNT_CHANGED",
  INVALID_TOKEN: "ACCOUNT_CHANGED",
  USER_NOT_FOUND: "ACCOUNT_CHANGED",
  FORBIDDEN: "ACCOUNT_CHANGED",
};

type Props = {
  email: string;
  /** The first page of this account. */
  home: string;
  /** Names the account that is shown here, for the server to compare. */
  confirmation: string;
};

export default function ConfirmAge({ email, home, confirmation }: Props) {
  const [ageConfirmed, setAgeConfirmed] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const t = useTranslations("Auth");
  const router = useRouter();
  const language = useLocale();
  const locale = language === "en" || language === "ru" ? language : "uz";

  async function send(path: string, destination: string, body?: object) {
    setLoading(true);
    setError("");
    try {
      const res = await fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: body && JSON.stringify(body),
      });
      if (res.ok) {
        router.replace(destination);
        return;
      }
      const data = await res.json();
      setError(ERRORS[data.error] ?? "SERVER_ERROR");
    } catch {
      setError("SERVER_ERROR");
    }
    setLoading(false);
  }

  function confirm(event: FormEvent) {
    event.preventDefault();
    return send("/api/auth/confirm-age", home, {
      confirmation,
      version: AGE_POLICY.version,
      locale,
      ageConfirmed,
    });
  }

  return (
    <div className="form-container">
      <h1 className="form-title">{t("confirmAge.title")}</h1>
      <p className="form-subtitle">
        {t("confirmAge.description")} <strong>{email}</strong>
      </p>

      <form onSubmit={confirm} className="form">
        <AgeConfirmation locale={locale} checked={ageConfirmed} onChange={setAgeConfirmed} />

        {error && (
          <p role="alert" className="error-msg">
            {t(error)}
          </p>
        )}

        <button type="submit" className="submit-btn" disabled={loading || !ageConfirmed}>
          {t("confirmAge.submit")}
        </button>
        <button
          type="button"
          className="cancel-btn"
          disabled={loading}
          onClick={() => send("/api/auth/logout", "/login")}
        >
          {t("confirmAge.logout")}
        </button>
      </form>

      <ConfirmationStyles />
    </div>
  );
}
