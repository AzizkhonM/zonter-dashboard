import type { ReactElement, ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";

/** Runs the real form with a small stand-in for React's hooks. */
const page = vi.hoisted(() => ({
  state: [] as unknown[],
  next: 0,
  router: { replace: vi.fn() },
}));

vi.mock("react", async (original) => ({
  ...(await original<object>()),
  useState: (initial: unknown) => {
    const index = page.next++;
    if (!(index in page.state)) page.state[index] = initial;
    return [page.state[index], (value: unknown) => { page.state[index] = value; }];
  },
}));
vi.mock("@/i18n/navigation", () => ({ useRouter: () => page.router }));
vi.mock("next-intl", async (original) => ({
  ...(await original<object>()),
  useLocale: () => "ru",
  useTranslations: () => (key: string) => key,
}));

import AgeConfirmation from "@/components/auth/AgeConfirmation";
import GoogleConfirmation from "@/components/auth/GoogleConfirmation";

type Element = ReactElement<{
  children?: ReactNode;
  className?: string;
  disabled?: boolean;
  checked?: boolean;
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

const get = (matches: (element: Element) => boolean) => {
  page.next = 0;
  return find(GoogleConfirmation({ id: "answer-1", email: "player@zonter.test" }), matches);
};
const withClass = (name: string) => get(({ props }) => props.className === name);
const checkbox = () => get(({ type }) => type === AgeConfirmation)!;
const submit = () => get(({ type }) => type === "form")!.props.onSubmit({ preventDefault() {} });

const requests: [string, unknown][] = [];
let answer: () => Response;

beforeEach(() => {
  Object.assign(page, { state: [], next: 0 });
  page.router.replace.mockReset();
  requests.length = 0;
  answer = () => Response.json({ success: true });
  vi.stubGlobal("fetch", async (path: string, { method, body }: RequestInit) => {
    expect(path).toBe("/api/auth/google-confirmation");
    requests.push([method!, body && JSON.parse(body as string)]);
    return answer();
  });
});

it("can be sent only with a ticked box, and sends exactly what it shows", async () => {
  expect(get(({ type }) => (type as unknown) === "strong")!.props.children).toBe("player@zonter.test");
  expect(checkbox().props).toMatchObject({ locale: "ru", checked: false });
  expect(withClass("submit-btn")!.props.disabled).toBe(true);
  checkbox().props.onChange(true);
  expect(withClass("submit-btn")!.props.disabled).toBe(false);
  await submit();
  expect(requests).toEqual([
    ["POST", { confirmation: "answer-1", version: "1", locale: "ru", ageConfirmed: true }],
  ]);
  expect(page.router.replace).toHaveBeenCalledExactlyOnceWith("/dashboard");
});

it.each([
  ["a known refusal", () => Response.json({ error: "GOOGLE_SIGN_IN_AGAIN" }, { status: 409 }), "GOOGLE_SIGN_IN_AGAIN"],
  ["an unknown refusal", () => Response.json({ error: "SOMETHING" }, { status: 400 }), "SERVER_ERROR"],
  ["an error page", () => new Response("<html>", { status: 500 }), "SERVER_ERROR"],
  ["no connection", () => { throw new TypeError("fetch failed"); }, "SERVER_ERROR"],
])("explains %s and stays on the page", async (_what, response, error) => {
  answer = response as () => Response;
  checkbox().props.onChange(true);
  await submit();
  expect(withClass("error-msg")!.props.children).toBe(error);
  expect(withClass("submit-btn")!.props.disabled).toBe(false);
  expect(requests).toHaveLength(1);
  expect(page.router.replace).not.toHaveBeenCalled();
});

it("cancels without confirming anything", async () => {
  await withClass("cancel-btn")!.props.onClick();
  expect(requests).toEqual([["DELETE", undefined]]);
  expect(page.router.replace).toHaveBeenCalledExactlyOnceWith("/login");
});
