import { readFileSync } from "node:fs";
import { createTranslator } from "next-intl";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CreateOrganizationPage from "@/app/[locale]/(dashboard)/dashboard/organizations/create/CreateOrganizationClient";
import { POST } from "@/app/api/organizations/route";
import { REFUSALS } from "@/lib/account-access";
import { signToken } from "@/lib/jwt";
import { prisma } from "@/lib/prisma";
import { r2 } from "@/lib/r2";
import en from "@/messages/en.json";
import ru from "@/messages/ru.json";
import uz from "@/messages/uz.json";
import { cookieJar, fetchDouble } from "./support/doubles";
import { createUser } from "./support/helpers";
import { captureLogs } from "./support/logs";

/**
 * The project has no browser tools for tests. These few lines keep the state of
 * this one component, so the real form can be filled in, sent and read.
 */
const page = vi.hoisted(() => ({
  locale: "en",
  slots: [] as unknown[],
  effects: [] as (() => unknown)[],
  next: 0,
}));
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
const push = vi.hoisted(() => vi.fn());

vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState(initial: unknown) {
    const slot = page.next++;
    if (!(slot in page.slots)) page.slots[slot] = initial;
    return [page.slots[slot], (value: unknown) => void (page.slots[slot] = value)];
  },
  useEffect(effect: () => unknown, dependencies: unknown[]) {
    const slot = page.next++;
    const before = page.slots[slot] as unknown[] | undefined;
    page.slots[slot] = dependencies;
    if (!before || dependencies.some((value, index) => value !== before[index])) page.effects.push(effect);
  },
}));
vi.mock("sonner", () => ({ toast }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push }),
  usePathname: () => `/${page.locale}/dashboard/organizations/create`,
}));
vi.mock("next-intl", async (original) => ({
  ...(await original<typeof import("next-intl")>()),
  useTranslations: (namespace: string) =>
    createTranslator({
      locale: page.locale,
      messages: { en, ru, uz }[page.locale as Locale],
      namespace,
    } as never),
}));

type Locale = "en" | "ru" | "uz";
const locales = ["en", "ru", "uz"] as const;
const texts = (locale: Locale): Record<string, string> =>
  ({ en, ru, uz })[locale].Dashboard.organization.errors;

type Props = {
  children?: ReactNode;
  type?: string;
  value?: string;
  disabled?: boolean;
  onChange?: (event: object) => void;
  onSubmit?: (event: object) => Promise<void>;
};

function elements(node: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Props>(node)) return [];
  return [node, ...elements(node.props.children)];
}
function render() {
  for (;;) {
    page.next = 0;
    const tree = CreateOrganizationPage();
    if (!page.effects.length) return elements(tree);
    page.effects.splice(0).forEach((effect) => effect());
  }
}

const isField = ({ type, props }: ReactElement<Props>) =>
  ["input", "select", "textarea"].includes(String(type)) && props.type !== "file";
const values = () => render().filter(isField).map(({ props }) => props.value);
const logoName = () =>
  render().find(({ props }) => (props as { className?: string }).className === "logo-name")?.props.children;
const button = () => render().find(({ props }) => props.type === "submit")!;
const submit = () => render().find(({ type }) => type === "form")!.props.onSubmit!({ preventDefault() {} });

// In the order of the form.
const filled = [
  "Private Club",
  "COMMUNITY",
  "Private University",
  "Private description",
  "https://club.zonter.test",
  "UZ",
  "TASHKENT_CITY",
  "Tashkent",
  "Private reason",
];
function fillIn(content = "\x89PNG\r\n\x1a\n") {
  filled.forEach((value, index) =>
    render().filter(isField)[index].props.onChange!({ target: { value } })
  );
  const bytes = Uint8Array.from(content, (character) => character.charCodeAt(0));
  const file = new File([bytes], "logo.png", { type: "image/png" });
  render().find(({ props }) => props.type === "file")!.props.onChange!({ target: { files: [file] } });
}

const drafts = new Map<string, string>();
const draft = () => JSON.parse(drafts.get("zonter-create-organization") ?? "null");

/** One message, and everything the applicant entered is still there. */
function expectMessage(message: string) {
  expect(message).toBeTruthy();
  expect(toast.error).toHaveBeenCalledExactlyOnceWith(message);
  expect(message).not.toMatch(/[A-Z]+_[A-Z]+|organization\.errors/);
  expect(toast.success).not.toHaveBeenCalled();
  expect(push).not.toHaveBeenCalled();
  expect(values()).toEqual(filled);
  expect(logoName()).toBe("logo.png");
  expect(draft()).toMatchObject({ name: "Private Club", reason: "Private reason" });
  expect(button().props.disabled).toBe(false); // It can be sent again.
}

let userId: string;

beforeEach(async () => {
  Object.assign(page, { locale: "en", slots: [], effects: [], next: 0 });
  vi.clearAllMocks();
  drafts.clear();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => drafts.get(key) ?? null,
    setItem: (key: string, value: string) => void drafts.set(key, value),
    removeItem: (key: string) => void drafts.delete(key),
  });
  vi.stubGlobal("window", { dispatchEvent: vi.fn() });
  vi.spyOn(r2, "send").mockImplementation((async () => ({})) as never);
  userId = (await createUser()).id;
  cookieJar.set("token", await signToken({ userId, role: "USER" }));
  // The form talks to the real API.
  fetchDouble.mockImplementation((url, init) => POST(new Request(new URL(url, "http://localhost:3000"), init)));
});
afterEach(() => vi.restoreAllMocks());

const source = readFileSync("app/api/organizations/route.ts", "utf8");
const codes = [
  ...new Set([
    ...[...source.matchAll(/error: "([A-Z_]+)"/g)].map(([, code]) => code),
    ...Object.values(REFUSALS).map(({ error }) => error), // From requireAccountApi().
    "SERVER_ERROR", // From unexpectedError().
  ]),
];
const improved = ["USER_NOT_FOUND", "FORBIDDEN", "INVALID_REQUEST_BODY", "INVALID_LOGO_TYPE"];

describe("the messages", () => {
  it.each(locales)("exist in %s, each with its own text", (locale) => {
    expect(codes).toEqual(expect.arrayContaining(improved));
    // The form always sends a valid language, so this one has only the general text.
    const own = codes
      .filter((code) => code !== "INVALID_LOCALE")
      .concat("NETWORK_ERROR") // From the form itself: there was no answer.
      .map((code) => texts(locale)[code]);
    expect(own.every(Boolean)).toBe(true);
    expect(new Set(own).size).toBe(own.length);
  });

  it("are translated", () => {
    for (const code of [...improved, "NETWORK_ERROR"]) {
      expect(new Set(locales.map((locale) => texts(locale)[code])).size, code).toBe(3);
    }
  });
});

describe("a refused application", () => {
  const all = locales.flatMap((locale) => codes.map((code) => [locale, code] as const));

  it.each(all)("in %s shows the text for %s and keeps the form", async (locale, code) => {
    page.locale = locale;
    fillIn();
    fetchDouble.mockImplementationOnce(async () => Response.json({ error: code }, { status: 400 }));
    await submit();
    expectMessage(texts(locale)[code] ?? texts(locale).SERVER_ERROR);
  });

  it.each([
    ["the account is deleted", () => prisma.user.delete({ where: { id: userId } }), "USER_NOT_FOUND"],
    [
      "the account is inactive",
      () => prisma.user.update({ where: { id: userId }, data: { isActive: false } }),
      "FORBIDDEN",
    ],
    ["the logo is not an image", () => fillIn("<svg>"), "INVALID_LOGO_TYPE"],
  ])("shows the right text from the real API when %s", async (_case, change, code) => {
    fillIn();
    await change();
    await submit();
    expectMessage(texts("en")[code]);
    expect(await prisma.organizationRequest.count()).toBe(0);
  });

  it("shows the general text for an unknown code", async () => {
    fillIn();
    fetchDouble.mockImplementationOnce(async () => Response.json({ error: "SOMETHING_NEW" }, { status: 400 }));
    await submit();
    expectMessage(texts("en").SERVER_ERROR);
  });

  it.each(locales)("in %s explains a lost connection, and can be sent again", async (locale) => {
    page.locale = locale;
    const logs = captureLogs();
    fillIn();
    fetchDouble.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await submit();
    expectMessage(texts(locale).NETWORK_ERROR);
    expect(logs.lines).toEqual([]);

    await submit(); // The connection is back.
    expect(toast.error).toHaveBeenCalledOnce();
    expect(toast.success).toHaveBeenCalledOnce();
    expect(await prisma.organizationRequest.count()).toBe(1);
  });

  it.each(locales)("in %s does not blame the connection for an unreadable answer", async (locale) => {
    page.locale = locale;
    captureLogs();
    fillIn();
    fetchDouble.mockResolvedValueOnce(new Response("<html>Bad gateway</html>", { status: 502 }));
    await submit();
    expectMessage(texts(locale).SERVER_ERROR);
  });
});

it("an accepted application is saved as before", async () => {
  fillIn();
  await submit();
  expect(toast.error).not.toHaveBeenCalled();
  expect(toast.success).toHaveBeenCalledExactlyOnceWith(en.Dashboard.organization.success.requestSubmitted);
  expect(push).toHaveBeenCalledExactlyOnceWith("/en/dashboard");
  expect(await prisma.organizationRequest.findMany()).toMatchObject([
    { userId, name: "Private Club", region: "TASHKENT_CITY", reason: "Private reason" },
  ]);
});
