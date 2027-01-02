import { readFileSync } from "node:fs";
import { createTranslator } from "next-intl";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import OrganizationDetailsPage from "@/app/[locale]/(admin)/admin/organizations/[slug]/OrganizationDetailsClient";
import { GET, PATCH } from "@/app/api/admin/organizations/[slug]/route";
import { signToken } from "@/lib/jwt";
import { prisma } from "@/lib/prisma";
import en from "@/messages/en.json";
import ru from "@/messages/ru.json";
import uz from "@/messages/uz.json";
import { cookieJar, fetchDouble } from "../support/doubles";
import { createUser } from "../support/helpers";
import { captureLogs } from "../support/logs";

/**
 * The project has no browser tools for tests. These few lines keep the state of
 * this one component, so the real page can be opened, clicked and read.
 */
const page = vi.hoisted(() => ({
  locale: "en",
  slots: [] as unknown[],
  effects: [] as (() => unknown)[],
  next: 0,
}));

vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState(initial: unknown) {
    const slot = page.next++;
    if (!(slot in page.slots)) page.slots[slot] = initial;
    const set = (value: unknown) => {
      page.slots[slot] = typeof value === "function" ? value(page.slots[slot]) : value;
    };
    return [page.slots[slot], set];
  },
  useRef: (current: unknown) => (page.slots[page.next++] ??= { current }),
  useEffect(effect: () => unknown, dependencies: unknown[]) {
    const slot = page.next++;
    const before = page.slots[slot] as unknown[] | undefined;
    page.slots[slot] = dependencies;
    if (!before || dependencies.some((value, index) => value !== before[index])) page.effects.push(effect);
  },
}));
vi.mock("next/navigation", () => ({ useParams: () => ({ slug: "club" }) }));
vi.mock("@/i18n/navigation", () => ({ Link: "a" }));
vi.mock("next-intl", async (original) => ({
  ...(await original<typeof import("next-intl")>()),
  useLocale: () => page.locale,
  useTranslations: (namespace: string) => translator(page.locale as Locale, namespace),
}));

type Locale = "en" | "ru" | "uz";
const messages = { en, ru, uz };
const translator = (locale: Locale, namespace: string) =>
  createTranslator({ locale, messages: messages[locale], namespace } as never) as unknown as (key: string) => string;
const text = (key: string) => translator(page.locale as Locale, "Admin.organizationDetails")(key);

type Props = {
  children?: ReactNode;
  action?: ReactNode;
  className?: string;
  value?: string;
  disabled?: boolean;
  onClick?: () => unknown;
  onChange?: (event: object) => void;
};

function render(): ReactElement<Props> {
  for (;;) {
    page.next = 0;
    const tree = OrganizationDetailsPage();
    if (!page.effects.length) return tree;
    page.effects.splice(0).forEach((effect) => effect());
  }
}

function elements(node: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Props>(node)) return [];
  return [node, ...elements(node.props.action), ...elements(node.props.children)];
}
const find = (type: string, content?: string) =>
  elements(render()).find(
    (element) => element.type === type && (content === undefined || element.props.children === content)
  );
const part = (className: string) => {
  const element = elements(render()).find(({ props }) => props.className === className);
  return element && renderToStaticMarkup(element);
};

const dialog = () => part("organization-confirm-modal-content");
const problem = () => part("organization-confirm-modal-error");
const shownStatus = () => part("organization-name-row");
const click = (key: string) => {
  const button = find("button", text(key));
  expect(button, key).toBeDefined();
  expect(button!.props.disabled ?? false, key).toBe(false);
  return button!.props.onClick!();
};
const confirmButton = () => find("button", text("confirm.confirm"))!;
const type = (value: string) => find("textarea")!.props.onChange!({ target: { value } });

async function openPage() {
  render();
  await vi.waitFor(() => expect(shownStatus()).toContain("Private Club"));
}
function openDialog(action: "suspend" | "archive" | "restore") {
  elements(render()).find(({ props }) => props.className === "organization-actions")!.props.onClick!();
  click(`actions.${action}`);
}

const params = { params: Promise.resolve({ slug: "club" }) };
const calls = (method: string) =>
  fetchDouble.mock.calls.filter(([, init]) => (init?.method ?? "GET") === method).length;
const savedStatus = async () =>
  (await prisma.organization.findUniqueOrThrow({ where: { slug: "club" } })).status;
const otherAdminSets = (status: "ACTIVE" | "SUSPENDED" | "ARCHIVED") =>
  prisma.organization.update({ where: { slug: "club" }, data: { status } });

/** Another administrator is faster, after the API has checked the status. */
function overtakenBy(status: "ACTIVE" | "SUSPENDED" | "ARCHIVED") {
  const transaction = prisma.$transaction.bind(prisma) as (run: unknown) => Promise<unknown>;
  vi.spyOn(prisma, "$transaction").mockImplementationOnce((async (run: unknown) => {
    await otherAdminSets(status);
    return transaction(run);
  }) as never);
}

beforeEach(async () => {
  Object.assign(page, { locale: "en", slots: [], effects: [], next: 0 });
  // The open menu listens for clicks outside it.
  vi.stubGlobal("document", { addEventListener() {}, removeEventListener() {} });
  await prisma.organization.deleteMany();
  const admin = await createUser({ email: "admin@zonter.test", role: "SUPER_ADMIN" });
  cookieJar.set("token", await signToken({ userId: admin.id, role: "SUPER_ADMIN" }));
  await prisma.organization.create({
    data: {
      name: "Private Club",
      slug: "club",
      type: "COMMUNITY",
      members: { create: { userId: admin.id, role: "OWNER" } },
    },
  });
  // The page talks to the real API.
  fetchDouble.mockImplementation(async (url, init) => {
    const request = new Request(new URL(url, "http://localhost:3000"), init);
    return init?.method === "PATCH" ? PATCH(request, params) : GET(request, params);
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await prisma.organization.deleteMany();
});

const source = readFileSync("app/api/admin/organizations/[slug]/route.ts", "utf8");
const codes = [
  ...new Set(
    [...source.slice(source.indexOf("export async function PATCH")).matchAll(/error: "([A-Z_]+)"/g)]
      .map(([, code]) => code)
      // From requireAdminApi() and unexpectedError().
      .concat("UNAUTHORIZED", "INVALID_TOKEN", "FORBIDDEN", "SERVICE_UNAVAILABLE", "SERVER_ERROR")
  ),
];

describe("the texts", () => {
  it("cover every error code of the API", () => {
    expect(codes).toEqual(
      expect.arrayContaining([
        "STATUS_CHANGED_CONCURRENTLY",
        "STATUS_ALREADY_SET",
        "INVALID_STATUS_TRANSITION",
        "REASON_REQUIRED",
        "INVALID_STATUS",
        "INVALID_REQUEST_BODY",
        "ORGANIZATION_NOT_FOUND",
        "SERVER_ERROR",
      ])
    );
    for (const locale of ["en", "ru", "uz"] as const) {
      const own: Record<string, string> = messages[locale].Admin.organizationDetails.errors;
      const shared: Record<string, string> = messages[locale].common.organization.errors;
      const texts = codes.map((code) => own[code] ?? shared[code]);
      expect(texts.every(Boolean), locale).toBe(true);
      expect(new Set(texts).size, locale).toBe(codes.length);
    }
  });
});

describe("a failed status change", () => {
  const all = (["en", "ru", "uz"] as const).flatMap((locale) => codes.map((code) => [locale, code] as const));

  it.each(all)("in %s shows %s in the dialog and keeps everything else", async (locale, code) => {
    page.locale = locale;
    await openPage();
    openDialog("suspend");
    type("My reason");
    const answer = fetchDouble.getMockImplementation()!;
    fetchDouble.mockImplementation(async (url, init) =>
      init?.method === "PATCH" ? Response.json({ error: code }, { status: 400 }) : answer(url, init)
    );
    await click("confirm.confirm");

    const own: Record<string, string> = messages[locale].Admin.organizationDetails.errors;
    const shared: Record<string, string> = messages[locale].common.organization.errors;
    expect(problem()).toContain('role="alert"');
    expect(problem()).toContain(own[code] ?? shared[code]);
    expect(problem()).not.toContain(code);
    expect(dialog()).toContain(own[code] ?? shared[code]);
    expect(find("textarea")!.props.value).toBe("My reason");
    expect(shownStatus()).toContain("Private Club");
    expect(part("organization-details-state organization-details-error")).toBeUndefined();
    expect(confirmButton().props.disabled).toBe(false);
    expect(calls("PATCH")).toBe(1);
  });

  it.each([
    ["the connection fails", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["the answer is not JSON", async () => new Response("<html>", { status: 502 })],
    ["the code is unknown", async () => Response.json({ error: "SOMETHING_NEW" }, { status: 400 })],
  ])("shows a general text when %s", async (_case, answer) => {
    await openPage();
    openDialog("suspend");
    type("My reason");
    fetchDouble.mockImplementationOnce(answer);
    await click("confirm.confirm");
    expect(problem()).toContain(text("errors.SERVER_ERROR"));
    expect(find("textarea")!.props.value).toBe("My reason");
  });

  it("is forgotten when the dialog is closed", async () => {
    await openPage();
    openDialog("suspend");
    type("My reason");
    fetchDouble.mockImplementationOnce(async () => Response.json({ error: "SERVER_ERROR" }, { status: 500 }));
    await click("confirm.confirm");
    click("confirm.cancel");
    expect(dialog()).toBeUndefined();
    openDialog("suspend");
    expect(problem()).toBeUndefined();
    expect(find("textarea")!.props.value).toBe("");
  });
});

describe("a status another administrator has changed", () => {
  it.each([
    ["long before", async () => void (await otherAdminSets("SUSPENDED"))],
    ["at the same moment", async () => overtakenBy("SUSPENDED")],
  ])("%s is shown on the page and in the dialog, and is not changed again", async (_when, changeIt) => {
    await openPage();
    await changeIt();
    expect(shownStatus()).toContain(text("status.active"));
    openDialog("archive");
    type("My reason");
    await click("confirm.confirm");

    expect(problem()).toContain(en.Admin.organizationDetails.errors.STATUS_CHANGED_CONCURRENTLY);
    expect(problem()).toContain(text("status.suspended"));
    expect(shownStatus()).toContain(text("status.suspended"));
    expect(find("textarea")!.props.value).toBe("My reason");
    expect(calls("PATCH")).toBe(1);
    expect(calls("GET")).toBe(2);
    expect(await savedStatus()).toBe("SUSPENDED");

    // Only a new, deliberate confirmation changes it.
    await click("confirm.confirm");
    expect(dialog()).toBeUndefined();
    expect(shownStatus()).toContain(text("status.archived"));
    expect(await savedStatus()).toBe("ARCHIVED");
  });

  it("cannot be confirmed again when it is already the wanted one", async () => {
    await openPage();
    openDialog("suspend");
    type("My reason");
    overtakenBy("SUSPENDED");
    await click("confirm.confirm");
    expect(problem()).toContain(text("status.suspended"));
    expect(confirmButton().props.disabled).toBe(true);
  });

  it("must be loaded before another attempt when loading it failed", async () => {
    captureLogs();
    await openPage();
    openDialog("archive");
    type("My reason");
    overtakenBy("SUSPENDED");
    const answer = fetchDouble.getMockImplementation()!;
    let offline = true;
    fetchDouble.mockImplementation(async (url, init) => {
      if (!init?.method && offline) throw new TypeError("Failed to fetch");
      return answer(url, init);
    });
    await click("confirm.confirm");
    expect(problem()).toContain(en.Admin.organizationDetails.errors.STATUS_CHANGED_CONCURRENTLY);
    expect(problem()).not.toContain("organization-status-dot"); // It is not known.

    offline = false;
    await click("confirm.confirm"); // Loads the status and sends nothing.
    expect(calls("PATCH")).toBe(1);
    expect(problem()).toContain(text("status.suspended"));
    expect(shownStatus()).toContain(text("status.suspended"));
    expect(await savedStatus()).toBe("SUSPENDED");
  });
});

describe("a successful status change", () => {
  it("closes the dialog and shows the new status", async () => {
    await openPage();
    openDialog("suspend");
    expect(confirmButton().props.disabled).toBe(true); // A reason is needed.
    type("  My reason ");
    await click("confirm.confirm");
    expect(dialog()).toBeUndefined();
    expect(shownStatus()).toContain(text("status.suspended"));
    expect(await savedStatus()).toBe("SUSPENDED");
    expect(JSON.parse(String(fetchDouble.mock.lastCall![1]!.body))).toEqual({
      status: "SUSPENDED",
      expectedStatus: "ACTIVE",
      reason: "My reason",
    });

    openDialog("restore");
    expect(find("textarea")).toBeUndefined();
    await click("confirm.confirm");
    expect(JSON.parse(String(fetchDouble.mock.lastCall![1]!.body))).toEqual({
      status: "ACTIVE",
      expectedStatus: "SUSPENDED",
    });
    expect(dialog()).toBeUndefined();
    expect(shownStatus()).toContain(text("status.active"));
    expect(calls("GET")).toBe(1);
  });
});
