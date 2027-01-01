import type { ReactElement, ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** Runs the real forms with a small stand-in for React's hooks. */
const page = vi.hoisted(() => ({
  pathname: "",
  state: [] as unknown[],
  effects: [] as (() => void)[],
  next: 0,
  router: { push: vi.fn(), replace: vi.fn() },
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
  useEffect: (effect: () => void) => { page.effects.push(effect); },
}));
vi.mock("next/navigation", async (original) => ({
  ...(await original<object>()),
  useRouter: () => page.router,
  usePathname: () => page.pathname,
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("next-intl", async (original) => ({
  ...(await original<object>()),
  useLocale: () => page.pathname.split("/")[1],
  useTranslations: () => (key: string) => key,
}));
vi.mock("next-auth/react", () => ({ signIn: () => {} }));

import AgeConfirmation from "@/components/auth/AgeConfirmation";
import AuthForm from "@/components/auth/AuthForm";
import OtpVerify from "@/components/auth/OtpVerify";
import { AGE_POLICY } from "@/lib/policy-acceptance";

const email = "player@zonter.test";

type Element = ReactElement<{
  children?: ReactNode;
  className?: string;
  placeholder?: string;
  disabled?: boolean;
  checked?: boolean;
  locale?: string;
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

const requests: unknown[] = [];
let answer: () => Response;
let show: () => ReactNode;

const get = (matches: (element: Element) => boolean) => {
  page.next = 0;
  page.effects = [];
  return find(show(), matches);
};
const checkbox = () => get(({ type }) => type === AgeConfirmation);
const button = () => get(({ props }) => props.className === "submit-btn")!;
const errorText = () => get(({ props }) => props.className === "error-msg")?.props.children;

beforeEach(() => {
  Object.assign(page, { state: [], effects: [], next: 0 });
  page.router.push.mockReset();
  requests.length = 0;
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  vi.stubGlobal("fetch", async (_path: string, init: RequestInit) => {
    requests.push(JSON.parse(init.body as string));
    return answer();
  });
});

it.each(["uz", "en", "ru"] as const)("the checkbox shows the published %s statement, unticked", (locale) => {
  const onChange = vi.fn();
  const label = AgeConfirmation({ locale, checked: false, onChange }) as Element;
  const [input, text] = label.props.children as Element[];
  expect(text.props.children).toBe(AGE_POLICY.statement[locale]);
  expect(input.props.checked).toBe(false);
  input.props.onChange({ target: { checked: true } });
  expect(onChange).toHaveBeenCalledExactlyOnceWith(true);
});

describe("the registration form", () => {
  const fill = (placeholder: string, value: string) =>
    get(({ props }) => props.placeholder === placeholder)!.props.onChange({ target: { value } });

  it("can be sent only with a ticked box, and sends its language", async () => {
    page.pathname = "/ru/register";
    show = () => AuthForm({ type: "register" });
    answer = () => Response.json({ success: true });
    fill("name", "New Player");
    fill("email", email);
    fill("password", "correct-horse-battery");
    fill("confirmPassword", "correct-horse-battery");

    expect(checkbox()!.props).toMatchObject({ locale: "ru", checked: false });
    expect(button().props.disabled).toBe(true);
    checkbox()!.props.onChange(true);
    expect(button().props.disabled).toBe(false);

    await get(({ type }) => type === "form")!.props.onSubmit({ preventDefault() {} });
    expect(requests).toEqual([expect.objectContaining({ email, locale: "ru", ageConfirmed: true })]);
    expect(page.router.push).toHaveBeenCalledWith("/ru/register/verify");
  });

  it("the login form has no checkbox", () => {
    page.pathname = "/en/login";
    show = () => AuthForm({ type: "login" });
    expect(checkbox()).toBeUndefined();
  });
});

describe("the code page", () => {
  async function open(ageConfirmationRequired: boolean) {
    page.pathname = "/en/register/verify";
    show = () => OtpVerify({ email });
    answer = () =>
      Response.json({ expiresAt: new Date(Date.now() + 60_000), blockedUntil: null, ageConfirmationRequired });
    get(() => false);
    page.effects[1](); // Loads the timer.
    await vi.waitFor(() => expect(typeof page.state[4]).toBe("number"));
    page.state[0] = "123456";
    requests.length = 0;
  }

  it("shows no checkbox after a registration", async () => {
    await open(false);
    expect(checkbox()).toBeUndefined();
    answer = () => Response.json({ success: true });
    await button().props.onClick();
    expect(requests).toEqual([{ email, code: "123456" }]);
  });

  it("asks after a login and sends the answer with the code", async () => {
    await open(true);
    expect(checkbox()!.props).toMatchObject({ locale: "en", checked: false });
    expect(button().props.disabled).toBe(true);
    checkbox()!.props.onChange(true);
    expect(button().props.disabled).toBe(false);
    answer = () => Response.json({ success: true });
    await button().props.onClick();
    expect(requests).toEqual([{ email, code: "123456", ageConfirmed: true, locale: "en" }]);
  });

  it("keeps the code when the server asks for the confirmation", async () => {
    await open(false);
    answer = () => Response.json({ error: "AGE_CONFIRMATION_REQUIRED" }, { status: 400 });
    await button().props.onClick();
    expect(errorText()).toBe("AGE_CONFIRMATION_REQUIRED");
    expect(checkbox()!.props.checked).toBe(false);
    expect(page.state[0]).toBe("123456");
  });
});
