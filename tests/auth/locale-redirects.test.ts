import type { ReactElement, ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Runs the real components with a small stand-in for React's hooks, because the
 * project has no browser test tools. The next-intl router is the real one.
 */
const page = vi.hoisted(() => ({
  pathname: "",
  query: "",
  locale: "",
  state: [] as unknown[],
  effects: [] as (() => void)[],
  next: 0,
  router: { push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() },
}));

vi.mock("react", async (original) => ({
  ...(await original<object>()),
  useState: (initial: unknown) => {
    const index = page.next++;
    if (!(index in page.state)) page.state[index] = initial;
    return [page.state[index], (value: unknown) => { page.state[index] = value; }];
  },
  useRef: (current: unknown) => ({ current }),
  useCallback: (callback: unknown) => callback,
  useMemo: (create: () => unknown) => create(),
  useEffect: (effect: () => void) => { page.effects.push(effect); },
}));
vi.mock("next/navigation", async (original) => ({
  ...(await original<object>()),
  useRouter: () => page.router,
  usePathname: () => page.pathname,
  useSearchParams: () => new URLSearchParams(page.query),
}));
vi.mock("use-intl", async (original) => ({
  ...(await original<object>()),
  useLocale: () => page.locale,
}));
vi.mock("next-intl", async (original) => ({
  ...(await original<object>()),
  useLocale: () => page.locale,
  useTranslations: () => (key: string) => key,
}));
vi.mock("next-auth/react", () => ({ signIn: () => {} }));

import AdminLayout from "@/app/[locale]/(admin)/layout";
import DashboardShell from "@/app/[locale]/(dashboard)/DashboardShell";
import { POST as login } from "@/app/api/auth/login/route";
import AuthForm from "@/components/auth/AuthForm";
import OtpVerify from "@/components/auth/OtpVerify";
import { createUser, PASSWORD } from "../support/helpers";

const email = "player@zonter.test";

type Element = ReactElement<{
  children?: ReactNode;
  className?: string;
  type?: string;
  onChange: (event: unknown) => void;
  onClick: () => Promise<void>;
  onSubmit: (event: unknown) => Promise<void>;
}>;

function find(node: ReactNode, matches: (element: Element) => boolean): Element | undefined {
  if (Array.isArray(node)) {
    return node.map((child) => find(child, matches)).find(Boolean);
  }
  const element = node as Element | null;
  if (!element?.props) return undefined;
  return matches(element) ? element : find(element.props.children, matches);
}

function get(show: () => ReactNode, matches: (element: Element) => boolean) {
  page.next = 0;
  page.effects = [];
  const element = find(show(), matches);
  if (!element) throw new Error("The element is not on the page.");
  return element;
}

const withClass = (name: string) => (element: Element) =>
  Boolean(element.props.className?.split(" ").includes(name));

function open(locale: string, pathname: string, query = "") {
  Object.assign(page, { locale, pathname, query, state: [], next: 0, effects: [] });
}

/** The dashboard menu only appears once React has run the effects. */
async function logOut(locale: string, path: string, answer: () => Response) {
  vi.stubGlobal("fetch", async () => answer());
  vi.stubGlobal("window", { addEventListener: () => {} });
  open(locale, path, "tab=security");
  const show = () => DashboardShell({ children: null });
  show();
  page.effects.forEach((effect) => effect());
  await get(show, withClass("sidebar-logout")).props.onClick();
}

/** Everything the page navigated to. */
const destinations = () => [
  ...page.router.push.mock.calls.map(([path]) => path),
  ...page.router.replace.mock.calls.map(([path]) => path),
];

beforeEach(() => {
  Object.values(page.router).forEach((method) => method.mockReset());
});

// Uzbek is the default language and has no prefix.
const languages = [
  ["uz", ""],
  ["en", "/en"],
  ["ru", "/ru"],
];

describe.each(languages)("in language %s", (locale, prefix) => {
  async function signIn(query = "") {
    // The form talks to the real login route.
    vi.stubGlobal("fetch", (path: string, init: RequestInit) =>
      login(new Request(`http://localhost:3000${path}`, init))
    );
    open(locale, `${prefix}/login`, query);
    const show = () => AuthForm({ type: "login" });
    for (const [type, value] of [["email", email], ["password", PASSWORD]]) {
      get(show, ({ props }) => props.type === type).props.onChange({ target: { value } });
    }
    await get(show, ({ type }) => type === "form").props.onSubmit({ preventDefault() {} });
  }

  it(`login goes from ${prefix}/login to ${prefix}/dashboard`, async () => {
    await createUser({ email });
    await signIn();
    expect(destinations()).toEqual([`${prefix}/dashboard`]);
  });

  it(`login takes an administrator to ${prefix}/admin`, async () => {
    await createUser({ email, role: "SUPER_ADMIN" });
    await signIn();
    expect(destinations()).toEqual([`${prefix}/admin`]);
  });

  it("login does not copy or follow the query", async () => {
    await createUser({ email });
    await signIn("step=verify&redirectTo=https://evil.test&returnTo=//evil.test");
    expect(destinations()).toEqual([`${prefix}/dashboard`]);
  });

  it(`an unverified user continues at ${prefix}/register/verify`, async () => {
    const saved = new Map<string, string>();
    vi.stubGlobal("localStorage", { setItem: (key: string, value: string) => saved.set(key, value) });
    await createUser({ email, isActive: false });
    await signIn("step=verify");
    expect(destinations()).toEqual([`${prefix}/register/verify`]);
    expect(saved.get("pendingEmail")).toBe(email);
    vi.unstubAllGlobals();
  });

  it("a wrong password does not leave the login page", async () => {
    await createUser({ email, password: "not-the-right-hash" });
    await signIn();
    expect(destinations()).toEqual([]);
  });

  it(`a correct code leads to ${prefix}/dashboard`, async () => {
    vi.stubGlobal("fetch", async () => Response.json({ success: true }));
    vi.stubGlobal("localStorage", { getItem: () => null, removeItem: () => {} });
    open(locale, `${prefix}/register/verify`, "session=expired");
    await get(() => OtpVerify({ email }), withClass("submit-btn")).props.onClick();
    expect(destinations()).toEqual([`${prefix}/dashboard`]);
  });

  it.each(["/dashboard", "/dashboard/profile"])(
    `logout goes from ${prefix}%s to ${prefix}/login`,
    async (path) => {
      await logOut(locale, prefix + path, () => Response.json({ success: true }));
      expect(destinations()).toEqual([`${prefix}/login`]);
      expect(page.router.refresh).toHaveBeenCalledOnce();
    }
  );

  it("a refused logout stays on the dashboard", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await logOut(locale, `${prefix}/dashboard`, () => Response.json({}, { status: 403 }));
    expect(destinations()).toEqual([]);
  });

  it(`admin logout goes from ${prefix}/admin/users to ${prefix}/login`, async () => {
    vi.stubGlobal("fetch", async () => Response.json({ success: true }));
    open(locale, `${prefix}/admin/users`, "page=2");
    const show = () => AdminLayout({ children: null });
    await get(show, withClass("admin-logout-button")).props.onClick();
    expect(destinations()).toEqual([`${prefix}/login`]);
    expect(page.router.refresh).toHaveBeenCalledOnce();
  });
});
