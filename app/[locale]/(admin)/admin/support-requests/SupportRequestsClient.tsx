"use client";

import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useLocale, useTranslations } from "next-intl";
import { toast } from "sonner";
import Filter from "@/components/admin/Filter";
import PageHeader from "@/components/admin/PageHeader";
import { formatDateTime } from "@/lib/format-date-time";
import styles from "./SupportRequests.module.css";

type SupportStatus = "OPEN" | "CLOSED";

type SupportRequest = {
  id: string;
  subject: string;
  status: SupportStatus;
  createdAt: string;
  sender: string | null;
};

type SupportRequestDetails = Omit<SupportRequest, "sender"> & {
  message: string;
  closedAt: string | null;
  user: { name: string | null; email: string } | null;
};

const FILTERS = ["OPEN", "CLOSED", "ALL"] as const;
const rowButtonId = (id: string) => `support-request-${id}`;

export default function SupportRequestsClient() {
  const t = useTranslations("Admin.supportRequests");
  const locale = useLocale() as "uz" | "en" | "ru";
  const [requests, setRequests] = useState<SupportRequest[]>([]);
  const [filter, setFilter] = useState<(typeof FILTERS)[number]>("OPEN");
  // An object, so opening the same request again also loads it again.
  const [opened, setOpened] = useState<{ id: string } | null>(null);
  const [state, setState] = useState<"loading" | "error" | "ready">("loading");
  const [details, setDetails] = useState<
    SupportRequestDetails | "loading" | "error"
  >("loading");
  const [closing, setClosing] = useState(false);
  const [closeFailedId, setCloseFailedId] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const filterRef = useRef<HTMLDivElement>(null);

  const selected = requests.find((request) => request.id === opened?.id);
  const shown = requests.filter(
    (request) => filter === "ALL" || request.status === filter,
  );

  useEffect(() => {
    async function load() {
      try {
        const response = await fetch("/api/admin/support-requests");
        if (!response.ok) throw new Error();
        setRequests((await response.json()).requests);
        setState("ready");
      } catch {
        setState("error");
      }
    }

    load();
  }, []);

  useEffect(() => {
    if (!opened) return;

    // Opening another request, or none, makes this answer outdated.
    const controller = new AbortController();
    const { signal } = controller;

    async function load(id: string) {
      try {
        const response = await fetch(`/api/admin/support-requests/${id}`, {
          signal,
        });
        if (!response.ok) throw new Error();
        const { request } = await response.json();
        if (!signal.aborted) setDetails(request);
      } catch {
        if (!signal.aborted) setDetails("error");
      }
    }

    load(opened.id);
    return () => controller.abort();
  }, [opened]);

  const openRequest = (id: string) => {
    setOpened({ id });
    setDetails("loading");
    setCloseFailedId(null);
    dialogRef.current?.showModal();
  };

  const focusFilter = () =>
    filterRef.current
      ?.querySelectorAll("button")
      [FILTERS.indexOf(filter)]?.focus();

  const closeDialog = () => {
    dialogRef.current?.close();
    if (!opened) return;

    const row = document.getElementById(rowButtonId(opened.id));
    if (row) row.focus();
    else focusFilter();

    setOpened(null);
    setDetails("loading");
  };

  const closeRequest = async (id: string) => {
    setClosing(true);
    setCloseFailedId(null);

    try {
      const response = await fetch(`/api/admin/support-requests/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "CLOSED" }),
      });
      if (!response.ok) throw new Error();

      const { request: closed } = await response.json();
      const focused = document.activeElement;
      flushSync(() => {
        setRequests((current) =>
          current.map((request) =>
            request.id === id ? { ...request, status: closed.status } : request,
          ),
        );
        setDetails((current) =>
          typeof current === "object" && current.id === id
            ? { ...current, ...closed }
            : current,
        );
      });
      // The dialog was already closed and the focused row has just disappeared.
      if (!dialogRef.current?.open && !focused?.isConnected) focusFilter();
      toast.success(t("toast.closed"));
    } catch {
      setCloseFailedId(id); // The open dialog covers the toast.
      toast.error(t("toast.error"));
    } finally {
      setClosing(false);
      // The pressed button is disabled or gone. Does nothing in a closed dialog.
      backRef.current?.focus();
    }
  };

  const status = (value: SupportStatus) => (
    <span className={`${styles.status} ${value === "OPEN" ? styles.open : ""}`}>
      {t(value === "OPEN" ? "status.open" : "status.closed")}
    </span>
  );

  return (
    <section className={styles.page}>
      <PageHeader title={t("title")} description={t("description")} />

      <div ref={filterRef}>
        <Filter
          value={filter}
          onChange={setFilter}
          options={FILTERS.map((value) => ({
            value,
            label: t(`filters.${value.toLowerCase() as "open" | "closed" | "all"}`),
          }))}
        />
      </div>

      {state !== "ready" || shown.length === 0 ? (
        <p className={styles.empty}>
          {t(state === "ready" ? "empty" : state)}
        </p>
      ) : (
        <div className={styles.tableWrapper}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>{t("fields.subject")}</th>
                <th>{t("fields.sender")}</th>
                <th>{t("fields.status")}</th>
                <th>{t("fields.created")}</th>
              </tr>
            </thead>

            <tbody>
              {shown.map((request) => (
                <tr key={request.id} onClick={() => openRequest(request.id)}>
                  <td>
                    <button
                      type="button"
                      id={rowButtonId(request.id)}
                      className={styles.subject}
                    >
                      {request.subject}
                    </button>
                  </td>
                  <td>{request.sender ?? t("deletedUser")}</td>
                  <td>{status(request.status)}</td>
                  <td>{formatDateTime(request.createdAt, locale)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <dialog
        ref={dialogRef}
        className={styles.modal}
        aria-labelledby="support-request-subject"
        onCancel={(event) => {
          event.preventDefault();
          closeDialog();
        }}
        onClose={() => {
          // Browsers may close it without asking, and may report that late,
          // when the next request is already open.
          if (!dialogRef.current?.open) closeDialog();
        }}
        // A double-click on a row must not also press a button in here.
        onClickCapture={(event) => {
          if (event.detail > 1) event.stopPropagation();
        }}
        onClick={(event) => {
          if (event.target === event.currentTarget) closeDialog();
        }}
      >
        <div className={styles.content}>
          <h2 id="support-request-subject">{selected?.subject}</h2>

          {typeof details === "string" ? (
            <p
              className={styles.notice}
              role={details === "error" ? "alert" : "status"}
            >
              {t(details === "error" ? "detailsError" : "loading")}
            </p>
          ) : (
            <>
              <dl className={styles.details}>
                <div>
                  <dt>{t("fields.sender")}</dt>
                  <dd>
                    {details.user
                      ? details.user.name || details.user.email
                      : t("deletedUser")}
                  </dd>
                </div>
                {details.user && (
                  <div>
                    <dt>{t("fields.email")}</dt>
                    <dd>{details.user.email}</dd>
                  </div>
                )}
                <div>
                  <dt>{t("fields.status")}</dt>
                  <dd>{status(details.status)}</dd>
                </div>
                <div>
                  <dt>{t("fields.created")}</dt>
                  <dd>{formatDateTime(details.createdAt, locale)}</dd>
                </div>
                {details.closedAt && (
                  <div>
                    <dt>{t("fields.closed")}</dt>
                    <dd>{formatDateTime(details.closedAt, locale)}</dd>
                  </div>
                )}
              </dl>

              <p className={styles.message}>{details.message}</p>
            </>
          )}

          {opened && closeFailedId === opened.id && (
            <p className={styles.notice} role="alert">
              {t("toast.error")}
            </p>
          )}

          <div className={styles.actions}>
            <button
              ref={backRef}
              type="button"
              className={styles.secondary}
              onClick={closeDialog}
            >
              {t("actions.back")}
            </button>

            {typeof details === "object" && details.status === "OPEN" && (
              <button
                type="button"
                className={styles.primary}
                onClick={() => closeRequest(details.id)}
                disabled={closing}
              >
                {t(closing ? "actions.closing" : "actions.close")}
              </button>
            )}
          </div>
        </div>
      </dialog>
    </section>
  );
}
