import type { ReactElement, ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";

// Only the request matters here, so React's hooks do nothing.
vi.mock("react", async (original) => ({
  ...(await original<object>()),
  useState: (initial: unknown) => [initial, () => {}],
  useRef: (current: unknown) => ({ current }),
  useCallback: (callback: unknown) => callback,
  useEffect: () => {},
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => {} }),
  usePathname: () => "/register/verify",
}));
vi.mock("next-intl", async (original) => ({
  ...(await original<object>()),
  useLocale: () => "en",
  useTranslations: () => (key: string) => key,
}));

import OtpVerify from "@/components/auth/OtpVerify";
import { savePendingRegistration } from "@/lib/pending-storage";

const email = "player@zonter.test";
const storage = new Map<string, string>();

type Element = ReactElement<{
  className?: string;
  children?: ReactNode;
  onClick: () => Promise<void>;
}>;

function find(node: ReactNode, className: string): Element | undefined {
  if (Array.isArray(node)) {
    return node.map((child) => find(child, className)).find(Boolean);
  }
  const element = node as Element | null;
  if (!element?.props) return undefined;
  if (element.props.className === className) return element;
  return find(element.props.children, className);
}

const save = (address: string) =>
  savePendingRegistration({ email: address, name: "Player", locale: "en" });

/** Verifies the code, while another tab does something before the answer. */
async function verify(meanwhile = () => {}) {
  vi.stubGlobal("fetch", async () => {
    meanwhile();
    return Response.json({ success: true });
  });
  await find(OtpVerify({ email }), "submit-btn")!.props.onClick();
}

beforeEach(() => {
  storage.clear();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  save(email);
});

it("forgets the registration once it is verified", async () => {
  await verify();
  expect(storage.size).toBe(0);
});

// Another tab can be interrupted between any two of its writes.
it.each([0, 1, 2, 3, 4])(
  "keeps a newer registration of which %i values are saved so far",
  async (count) => {
    const before = [...storage];
    save("other@zonter.test");
    const newer = [...storage];
    storage.clear();
    before.forEach(([key, value]) => storage.set(key, value));

    await verify(() =>
      newer.slice(0, count).forEach(([key, value]) => storage.set(key, value))
    );
    newer.slice(count).forEach(([key, value]) => storage.set(key, value));

    expect(newer.map(([key]) => key)[0]).toBe("pendingId");
    expect([...storage].sort()).toEqual(newer.sort());
  }
);

// The account is verified now, so nothing is left to continue.
it("forgets a newer registration for the same email", async () => {
  await verify(() => save(email));
  expect(storage.size).toBe(0);
});

it("keeps a newer registration when the verified email starts like it", async () => {
  await verify(() => save(`${email}.org`));
  expect(storage.get("pendingEmail")).toBe(`${email}.org`);
});
