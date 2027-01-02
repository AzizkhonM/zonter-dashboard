import { NextIntlClientProvider, createTranslator } from "next-intl";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DashboardShell from "@/app/[locale]/(dashboard)/DashboardShell";
import Organizations from "@/app/[locale]/(dashboard)/dashboard/organizations/page";
import Dashboard from "@/app/[locale]/(dashboard)/dashboard/page";
import { GET as me } from "@/app/api/auth/me/route";
import { signToken } from "@/lib/jwt";
import { prisma } from "@/lib/prisma";
import en from "@/messages/en.json";
import ru from "@/messages/ru.json";
import uz from "@/messages/uz.json";
import { cookieJar } from "./support/doubles";
import { createUser } from "./support/helpers";

const messages = { uz, en, ru };
type Locale = keyof typeof messages;

/**
 * The project has no browser tools for tests. The menu draws itself only after
 * its effects, so these few lines keep its state from one drawing to the next.
 */
const browser = vi.hoisted(() => ({
  locale: "en",
  path: "/",
  state: [] as unknown[],
  next: 0,
  effects: [] as (() => unknown)[],
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState(initial: unknown) {
    const index = browser.next++;
    if (!(index in browser.state)) browser.state[index] = initial;
    return [browser.state[index], (value: unknown) => { browser.state[index] = value; }];
  },
  useEffect: (effect: () => unknown) => void browser.effects.push(effect),
}));
vi.mock("next/navigation", async (original) => ({
  ...(await original<typeof import("next/navigation")>()),
  usePathname: () => browser.path,
  useRouter: () => ({}),
}));
vi.mock("next-intl/server", () => ({
  getTranslations: async (namespace: string) => {
    const locale = browser.locale as Locale;
    return createTranslator({ locale, messages: messages[locale], namespace } as never);
  },
}));

function draw(content: ReactNode) {
  browser.next = 0;
  browser.effects = [];
  const locale = browser.locale as Locale;
  return renderToStaticMarkup(
    createElement(NextIntlClientProvider, { locale, messages: messages[locale] } as never, content)
  );
}

const hrefsIn = (html: string) =>
  (html.match(/<a [^>]+>/g) ?? []).map((tag) => /href="([^"]+)"/.exec(tag)?.[1]);

/** Opens the menu of the signed-in user, with the real answer about them. */
async function menu() {
  browser.state = [];
  const shell = createElement(DashboardShell, null as never, null);
  draw(shell);
  for (const effect of browser.effects) effect();
  await vi.waitFor(() => expect(browser.state).toContain("Test Player"));
  return draw(shell);
}

const open = async (page: typeof Dashboard) =>
  draw(await page({ params: Promise.resolve({ locale: browser.locale }) }));

const joinClub = () =>
  prisma.organization.create({
    data: {
      name: "Samarkand Club",
      slug: "samarkand-club",
      type: "COMMUNITY",
      status: "SUSPENDED",
      country: "UZ",
      city: "Samarkand",
      logoUrl: "logos/club.png",
      members: { create: { userId: "user-1", role: "OWNER" } },
    },
  });

beforeEach(async () => {
  await createUser({ id: "user-1" });
  cookieJar.set("token", await signToken({ userId: "user-1", role: "USER" }));
  vi.stubGlobal("fetch", () => me());
  vi.stubGlobal("window", { addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal("document", { addEventListener() {}, removeEventListener() {} });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await prisma.organization.deleteMany();
});

describe.each([
  ["uz", ""],
  ["en", "/en"],
  ["ru", "/ru"],
] as [Locale, string][])("dashboard in %s", (locale, prefix) => {
  const text = messages[locale].Dashboard;

  beforeEach(() => {
    browser.locale = locale;
    browser.path = `${prefix}/dashboard`;
  });

  // Phones and desktops share one menu.
  it("has only existing pages in the menu, besides language and logout", async () => {
    const pages = ["/dashboard", "/dashboard/profile", "/dashboard/help"];
    const html = await menu();
    expect(hrefsIn(html)).toEqual(pages.map((page) => prefix + page));
    expect(html.match(/<aside/g)).toHaveLength(1);
    expect(html).toContain("locale-trigger");
    expect(html).toContain(`>${text.sidebar.logout}</button>`);

    await joinClub();
    pages.splice(1, 0, "/dashboard/organizations");
    expect(hrefsIn(await menu())).toEqual(pages.map((page) => prefix + page));
  });

  it("offers to create an organization, but shows no invitations", async () => {
    const html = await open(Dashboard);
    expect(hrefsIn(html)).toEqual([`${prefix}/dashboard/organizations/create`]);
    expect(html).toContain(text.main.createorg);
    expect(html).not.toContain(text.main.buttonjoinorg);
    expect(html).toContain(text.main.noorgs);
  });

  it("keeps the statistics of a member", async () => {
    await joinClub();
    const html = await open(Dashboard);
    expect(hrefsIn(html)).toEqual([`${prefix}/dashboard/organizations`]);
    expect(html.match(/class="stat-card"/g)).toHaveLength(4);
  });

  it("shows an organization with its details and without a link", async () => {
    await joinClub();
    const html = await open(Organizations);
    expect(hrefsIn(html)).toEqual([`${prefix}/dashboard/organizations/create`]);

    const card = /<article[\s\S]*<\/article>/.exec(html)![0];
    expect(card).not.toMatch(/<a |<button|onclick|role="(link|button)"/i);
    const { statuses, roles, organization } = messages[locale].common;
    for (const detail of [
      "Samarkand Club",
      "/samarkand-club",
      "/logos/club.png",
      "Samarkand, ",
      statuses.suspended,
      roles.owner,
      organization.types.community,
    ]) {
      expect(card).toContain(detail);
    }
  });
});
