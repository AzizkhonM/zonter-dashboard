import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** Runs the real form with a small stand-in for React's hooks. */
const page = vi.hoisted(() => ({
  state: [] as unknown[],
  next: 0,
  language: "ru",
  path: "/en/dashboard",
  router: { replace: vi.fn(), push: vi.fn(), refresh: vi.fn() },
}));

vi.mock("react", async (original) => ({
  ...(await original<object>()),
  useState: (initial: unknown) => {
    const index = page.next++;
    if (!(index in page.state)) page.state[index] = initial;
    return [page.state[index], (value: unknown) => { page.state[index] = value; }];
  },
  useEffect: (effect: () => unknown) => void effect(),
}));
vi.mock("@/i18n/navigation", () => ({ useRouter: () => page.router, usePathname: () => page.path, Link: "a" }));
vi.mock("next/navigation", () => ({ useRouter: () => page.router, usePathname: () => page.path }));
vi.mock("next-intl", async (original) => ({
  ...(await original<object>()),
  useLocale: () => page.language,
  useTranslations: () => (key: string) => key,
}));
vi.mock("@/components/AdminLang", () => ({ default: () => null }));
vi.mock("@/components/LocaleDash", () => ({ default: () => null }));

import AdminLayout from "@/app/[locale]/(admin)/layout";
import DashboardShell from "@/app/[locale]/(dashboard)/DashboardShell";
import AgeConfirmation from "@/components/auth/AgeConfirmation";
import ConfirmAge from "@/components/auth/ConfirmAge";
import { AGE_POLICY } from "@/lib/policy-acceptance";

type Element = ReactElement<{
  children?: ReactNode;
  className?: string;
  disabled?: boolean;
  checked?: boolean;
  locale: keyof typeof AGE_POLICY.statement;
  onChange: (value: unknown) => void;
  onClick: () => Promise<void>;
  onSubmit: (event: unknown) => Promise<void>;
}>;

function find(node: ReactNode, matches: (element: Element) => boolean): Element | undefined {
  if (Array.isArray(node)) return node.map((child) => find(child, matches)).find(Boolean);
  const element = node as Element | null;
  if (!element?.props) return undefined;
  return matches(element) ? element : find(element.props.children, matches);
}

const shown = { email: "player@zonter.test", home: "/admin", confirmation: "account-1" };
const get = (matches: (element: Element) => boolean) => {
  page.next = 0;
  return find(ConfirmAge(shown), matches);
};
const withClass = (name: string) => get(({ props }) => props.className === name);
const checkbox = () => get(({ type }) => type === AgeConfirmation)!;
const submit = () => get(({ type }) => type === "form")!.props.onSubmit({ preventDefault() {} });

const requests: [string, unknown][] = [];
let answer: () => Response;

beforeEach(() => {
  Object.assign(page, { state: [], next: 0, language: "ru" });
  for (const method of Object.values(page.router)) method.mockReset();
  requests.length = 0;
  answer = () => Response.json({ success: true });
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (init) expect(init.method).toBe("POST");
    requests.push([path, init?.body && JSON.parse(init.body as string)]);
    return answer();
  });
});

describe("the form", () => {
  it.each(["uz", "en", "ru"] as const)("shows the published statement in %s", (language) => {
    page.language = language;
    const html = renderToStaticMarkup(checkbox());
    expect(html).toContain(`<span>${AGE_POLICY.statement[language]}</span>`);
  });

  it("can be sent only with a ticked box, and sends exactly what it shows", async () => {
    expect(get(({ type }) => (type as unknown) === "strong")!.props.children).toBe(shown.email);
    expect(checkbox().props).toMatchObject({ locale: "ru", checked: false });
    expect(withClass("submit-btn")!.props.disabled).toBe(true);
    checkbox().props.onChange(true);
    expect(withClass("submit-btn")!.props.disabled).toBe(false);
    await submit();
    expect(requests).toEqual([
      [
        "/api/auth/confirm-age",
        { confirmation: "account-1", version: "1", locale: "ru", ageConfirmed: true },
      ],
    ]);
    expect(page.router.replace).toHaveBeenCalledExactlyOnceWith("/admin");
  });

  const refusal = (error: string, status: number) => () => Response.json({ error }, { status });
  it.each<[string, () => Response, string]>([
    ["a new statement", refusal("POLICY_CHANGED", 409), "POLICY_CHANGED"],
    ["another account", refusal("ACCOUNT_CHANGED", 409), "ACCOUNT_CHANGED"],
    ["an ended session", refusal("UNAUTHORIZED", 401), "ACCOUNT_CHANGED"],
    ["an inactive account", refusal("FORBIDDEN", 403), "ACCOUNT_CHANGED"],
    ["an outage", refusal("SERVICE_UNAVAILABLE", 503), "SERVICE_UNAVAILABLE"],
    ["an unknown refusal", refusal("SOMETHING", 400), "SERVER_ERROR"],
    ["an error page", () => new Response("<html>", { status: 500 }), "SERVER_ERROR"],
    ["no connection", () => { throw new TypeError("fetch failed"); }, "SERVER_ERROR"],
  ])("explains %s, and sends nothing again by itself", async (_what, response, error) => {
    answer = response;
    checkbox().props.onChange(true);
    await submit();
    expect(withClass("error-msg")!.props.children).toBe(error);
    expect(withClass("submit-btn")!.props.disabled).toBe(false);
    expect(requests).toHaveLength(1);
    expect(page.router.replace).not.toHaveBeenCalled();
  });

  it("offers only logging out instead", async () => {
    await withClass("cancel-btn")!.props.onClick();
    expect(requests).toEqual([["/api/auth/logout", undefined]]);
    expect(page.router.replace).toHaveBeenCalledExactlyOnceWith("/login");
  });

  it("stays on the page if logging out fails", async () => {
    answer = refusal("FORBIDDEN", 403);
    await withClass("cancel-btn")!.props.onClick();
    expect(withClass("error-msg")).toBeDefined();
    expect(page.router.replace).not.toHaveBeenCalled();
  });
});

describe("a tab that was open before", () => {
  const reload = vi.fn();
  beforeEach(() => {
    reload.mockReset();
    vi.stubGlobal("window", { addEventListener() {}, removeEventListener() {}, location: { reload } });
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  const menus: [string, () => unknown][] = [
    ["the dashboard", () => DashboardShell({ children: null })],
    ["the admin area", () => AdminLayout({ children: null })],
  ];

  it.each(menus)("of %s is loaded again, and the server leads it to the confirmation", async (_what, render) => {
    answer = () =>
      Response.json({ user: null, error: "AGE_CONFIRMATION_REQUIRED" }, { status: 403 });
    render();
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());
  });

  it.each(menus)("of %s stays where it is after other refusals", async (_what, render) => {
    for (const error of ["FORBIDDEN", "SERVICE_UNAVAILABLE"]) {
      answer = () => Response.json({ user: null, error }, { status: 403 });
      render();
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(requests).toHaveLength(2);
    expect(reload).not.toHaveBeenCalled();
  });
});
