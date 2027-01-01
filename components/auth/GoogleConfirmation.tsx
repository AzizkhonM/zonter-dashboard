"use client";

import { useState, type FormEvent } from "react";
import { useLocale, useTranslations } from "next-intl";
import "@/app/globals.css";
import AgeConfirmation from "@/components/auth/AgeConfirmation";
import { useRouter } from "@/i18n/navigation";
import { AGE_POLICY } from "@/lib/policy-acceptance";

const ERRORS = [
  "AGE_CONFIRMATION_REQUIRED",
  "GOOGLE_SESSION_EXPIRED",
  "GOOGLE_SIGN_IN_AGAIN",
  "POLICY_CHANGED",
];

/** `id` names the Google answer whose email is shown here. */
export default function GoogleConfirmation({ id, email }: { id: string; email: string }) {
  const [ageConfirmed, setAgeConfirmed] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const t = useTranslations("Auth");
  const router = useRouter();
  const language = useLocale();
  const locale = language === "en" || language === "ru" ? language : "uz";

  async function send(method: "POST" | "DELETE", destination: string, body?: object) {
    setLoading(true);
    setError("");
    try {
      const res = await fetch("/api/auth/google-confirmation", {
        method,
        headers: { "Content-Type": "application/json" },
        body: body && JSON.stringify(body),
      });
      if (res.ok) {
        router.replace(destination);
        return;
      }
      const data = await res.json();
      setError(ERRORS.includes(data.error) ? data.error : "SERVER_ERROR");
    } catch {
      setError("SERVER_ERROR");
    }
    setLoading(false);
  }

  function confirm(event: FormEvent) {
    event.preventDefault();
    return send("POST", "/dashboard", {
      confirmation: id,
      version: AGE_POLICY.version,
      locale,
      ageConfirmed,
    });
  }

  return (
    <div className="form-container">
      <h1 className="form-title">{t("googleConfirm.title")}</h1>
      <p className="form-subtitle">
        {t("googleConfirm.description")} <strong>{email}</strong>
      </p>

      <form onSubmit={confirm} className="form">
        <AgeConfirmation locale={locale} checked={ageConfirmed} onChange={setAgeConfirmed} />

        {error && (
          <p role="alert" className="error-msg">
            {t(error)}
          </p>
        )}

        <button type="submit" className="submit-btn" disabled={loading || !ageConfirmed}>
          {t("googleConfirm.submit")}
        </button>
        <button
          type="button"
          className="cancel-btn"
          disabled={loading}
          onClick={() => send("DELETE", "/login")}
        >
          {t("googleConfirm.cancel")}
        </button>
      </form>

      <style>{`
        .form-container { width: 100%; max-width: 400px; }
        .form-title {
          font-size: 2rem;
          font-weight: 700;
          color: var(--text-white);
          margin-bottom: 6px;
          letter-spacing: -0.5px;
        }
        .form-subtitle {
          font-size: 0.9rem;
          color: var(--text-muted);
          margin-bottom: 28px;
        }
        .form-subtitle strong { color: var(--text-white); overflow-wrap: anywhere; }
        .form { display: flex; flex-direction: column; gap: 12px; }
        .error-msg { font-size: 0.82rem; color: var(--error); padding: 0 2px; }
        .submit-btn, .cancel-btn {
          width: 100%;
          padding: 14px;
          font-size: 0.95rem;
          font-weight: 600;
          border: none;
          border-radius: var(--radius);
          cursor: pointer;
          transition: background 0.2s;
        }
        .submit-btn { background: var(--primary); color: #fff; margin-top: 4px; }
        .submit-btn:hover { background: var(--primary-hover); }
        .cancel-btn {
          background: transparent;
          border: 1.5px solid var(--input-border);
          color: var(--text-primary);
        }
        .submit-btn:disabled, .cancel-btn:disabled { opacity: 0.6; cursor: not-allowed; }
      `}</style>
    </div>
  );
}
