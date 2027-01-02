import { NextIntlClientProvider } from "next-intl";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import AdminLayout from "@/app/[locale]/(admin)/layout";
import Home from "@/app/[locale]/(public)/page";
import Footer from "@/components/landing/Footer";
import en from "@/messages/en.json";
import ru from "@/messages/ru.json";
import uz from "@/messages/uz.json";

/** The path in the address bar. The language handling of next-intl is real. */
const browser = vi.hoisted(() => ({ path: "/" }));
vi.mock("next/navigation", async (original) => ({
  ...(await original<typeof import("next/navigation")>()),
  usePathname: () => browser.path,
  useRouter: () => ({}),
}));

const messages = { uz, en, ru };
type Locale = keyof typeof messages;
const prefixes: [Locale, string][] = [
  ["uz", ""],
  ["en", "/en"],
  ["ru", "/ru"],
];

function render(component: ComponentType<never>, locale: Locale, path: string) {
  browser.path = path;
  return renderToStaticMarkup(
    createElement(
      NextIntlClientProvider,
      { locale, messages: messages[locale] } as never,
      createElement(component)
    )
  );
}

const linksIn = (html: string) =>
  (html.match(/<a [^>]+>/g) ?? []).map((tag) => ({
    href: /href="([^"]+)"/.exec(tag)?.[1],
    active: tag.includes("admin-nav-item-active"),
  }));

describe.each(prefixes)("landing page in %s", (locale, prefix) => {
  it("has a Footer that keeps the language and has no missing pages", () => {
    const hrefs = linksIn(render(Footer, locale, prefix || "/")).map(({ href }) => href);
    expect(hrefs).toEqual([
      prefix || "/",
      "#features",
      "#how-it-works",
      "#get-started",
      `${prefix}/login`,
      `${prefix}/register`,
    ]);
  });

  it("keeps the language in every link to another page", () => {
    const hrefs = linksIn(render(Home as never, locale, prefix || "/")).map(({ href }) => href!);
    expect(hrefs.filter((href) => href.startsWith("/"))).toEqual([
      // Header: logo, desktop buttons, mobile menu buttons
      prefix || "/",
      `${prefix}/login`,
      `${prefix}/register`,
      `${prefix}/login`,
      `${prefix}/register`,
      // Hero
      `${prefix}/register`,
      // FinalCTA
      `${prefix}/register`,
      `${prefix}/register`,
      // Footer
      prefix || "/",
      `${prefix}/login`,
      `${prefix}/register`,
    ]);
  });

  it("has no link to a missing section", () => {
    const html = render(Home as never, locale, prefix || "/");
    const ids = linksIn(html).flatMap(({ href }) => (href?.startsWith("#") ? [href.slice(1)] : []));
    expect([...new Set(ids)].sort()).toEqual(["features", "get-started", "how-it-works"]);
    for (const id of ids) expect(html.split(` id="${id}"`), id).toHaveLength(2);
  });

  it.each([
    ["features", 4], // the Header twice, the Hero and the Footer
    ["how-it-works", 3],
    ["get-started", 1],
  ])("has exactly one section for its links to #%s", (id, links) => {
    const html = render(Home as never, locale, prefix || "/");
    expect(linksIn(html).filter(({ href }) => href === `#${id}`)).toHaveLength(links);
    expect(html.split(` id="${id}"`)).toHaveLength(2);
  });
});

describe.each(prefixes)("admin menu in %s", (locale, prefix) => {
  const pages = ["/admin", "/admin/organizations", "/admin/organization-requests", "/admin/support-requests"];

  it.each([
    ["/admin", "/admin"],
    ["/admin/organizations", "/admin/organizations"],
    ["/admin/organizations/some-club", "/admin/organizations"],
    ["/admin/organization-requests", "/admin/organization-requests"],
    ["/admin/support-requests", "/admin/support-requests"],
  ])("on %s has only the existing pages and marks %s", (path, active) => {
    const html = render(AdminLayout as never, locale, prefix + path);
    expect(linksIn(html)).toEqual(
      pages.map((page) => ({ href: prefix + page, active: page === active }))
    );
    expect(html).toContain("admin-logout-button");
  });
});
