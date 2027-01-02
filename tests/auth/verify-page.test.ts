import type { ReactElement } from "react";
import { beforeEach, expect, it, vi } from "vitest";

/**
 * The project has no browser test tools, so this runs the real page with a
 * small stand-in for React's hooks. React itself discards the state of a
 * component, here the digits and timers, whenever its key changes.
 */
const page = vi.hoisted(() => ({
  state: undefined as unknown,
  effect: undefined as undefined | (() => () => void),
  replace: vi.fn(),
}));

vi.mock("react", async (original) => ({
  ...(await original<object>()),
  useState: (initial: unknown) => {
    if (page.state === undefined) page.state = initial;
    return [page.state, (value: unknown) => { page.state = value; }];
  },
  useEffect: (effect: () => () => void) => { page.effect = effect; },
}));
vi.mock("next/navigation", () => ({ useRouter: () => page }));
vi.mock("@/components/auth/OtpVerify", () => ({ default: "code-page" }));

import VerifyPage from "@/app/[locale]/(auth)/register/verify/page";

const email = "player@zonter.test";
const storage = new Map<string, string>();
const listeners = new Set<() => void>();

const shown = () => VerifyPage() as ReactElement<{ email: string }> | null;

function open() {
  expect(shown()).toBeNull();
  return page.effect!();
}

/** Another tab changes the saved registration. */
function otherTab(changes: Record<string, string | null>) {
  for (const [key, value] of Object.entries(changes)) {
    if (value === null) storage.delete(key);
    else storage.set(key, value);
    listeners.forEach((listener) => listener());
  }
}

beforeEach(() => {
  page.state = undefined;
  page.replace.mockReset();
  listeners.clear();
  storage.clear();
  storage.set("pendingId", "first").set("pendingEmail", email);
  vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key) ?? null });
  vi.stubGlobal("window", {
    addEventListener: (_: "storage", listener: () => void) => listeners.add(listener),
    removeEventListener: (_: "storage", listener: () => void) => listeners.delete(listener),
  });
});

it("starts over when another tab registers the same email again", () => {
  open();
  const before = shown()!;
  otherTab({ pendingId: "second", pendingEmail: email });
  expect(shown()!.key).not.toBe(before.key);
  expect(shown()!.props.email).toBe(email);
  expect(page.replace).not.toHaveBeenCalled();
});

it("starts over with the new email when another tab registers one", () => {
  open();
  const before = shown()!;
  otherTab({ pendingId: "second", pendingEmail: "other@zonter.test" });
  expect(shown()!.key).not.toBe(before.key);
  expect(shown()!.props.email).toBe("other@zonter.test");
  expect(page.replace).not.toHaveBeenCalled();
});

it("does not keep the old digits when only the email changes", () => {
  open();
  const before = shown()!;
  otherTab({ pendingEmail: "other@zonter.test" });
  expect(shown()!.key).not.toBe(before.key);
});

it("keeps the digits and timer when something else is saved", () => {
  open();
  const before = shown()!;
  otherTab({ pendingName: "Player", theme: "dark" });
  expect(shown()!.key).toBe(before.key);
});

it("hides the code page and leaves when another tab finishes", () => {
  open();
  expect(shown()).not.toBeNull();
  otherTab({ pendingId: null, pendingEmail: null });
  expect(shown()).toBeNull();
  expect(page.replace).toHaveBeenCalledWith(".");
});

it("leaves when it is opened without a registration", () => {
  storage.clear();
  open();
  expect(shown()).toBeNull();
  expect(page.replace).toHaveBeenCalledWith(".");
});

it("stops listening when the user leaves the page", () => {
  const leave = open();
  expect(listeners.size).toBe(1);
  leave();
  expect(listeners.size).toBe(0);
});
