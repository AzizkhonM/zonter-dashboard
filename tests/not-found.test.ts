import { readdirSync } from "node:fs";
import { getSortedRoutes } from "next/dist/shared/lib/router/utils/sorted-routes";
import { getRouteMatcher } from "next/dist/shared/lib/router/utils/route-matcher";
import { getRouteRegex } from "next/dist/shared/lib/router/utils/route-regex";
import { NextRequest } from "next/server";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import LocaleLayout from "@/app/[locale]/layout";
import NotFound from "@/app/not-found";
import en from "@/messages/en.json";
import ru from "@/messages/ru.json";
import uz from "@/messages/uz.json";
import middleware from "@/middleware";

// These tests do not start a server. They cannot show the status of an answer
// or whether the scripts of the 404 page have a nonce.

const LANGUAGE_HEADER = "x-next-intl-locale";

const request = vi.hoisted(() => ({
  locale: undefined as string | undefined,
  connection: vi.fn(async () => {}),
}));

vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  connection: request.connection,
}));

// Translations only work inside a running Next.js server, so this does the same
// with the project's own language settings.
vi.mock("next-intl/server", async () => {
  const { createTranslator } = await import("next-intl");
  const settings = async () => {
    const { default: config } = await import("@/i18n/request");
    return config({ requestLocale: Promise.resolve(request.locale) });
  };
  return {
    getRequestConfig: (config: unknown) => config,
    getLocale: async () => (await settings()).locale,
    getMessages: async () => (await settings()).messages,
    getTranslations: async (namespace: string) =>
      createTranslator({ ...(await settings()), namespace } as Parameters<typeof createTranslator>[0]),
  };
});

beforeEach(() => {
  request.locale = undefined;
  request.connection.mockReset().mockResolvedValue(undefined);
});

const show = async () => renderToStaticMarkup(await NotFound());

describe("the 404 page", () => {
  it.each([
    ["uz", uz, "/"],
    ["en", en, "/en"],
    ["ru", ru, "/ru"],
  ])("is in %s and links to that home page", async (locale, messages, home) => {
    request.locale = locale;
    const html = await show();
    for (const text of Object.values(messages.common.notFound)) expect(html).toContain(text);
    expect(html).toContain(`href="${home}"`);
  });

  it.each([undefined, "", "de", "EN", "old.php", "../en"])(
    "is in Uzbek for the language %j",
    async (locale) => {
      request.locale = locale;
      const html = await show();
      expect(html).toContain(uz.common.notFound.title);
      expect(html).toContain('href="/"');
    }
  );

  it("is not made before there is a request", async () => {
    // Next.js stops a page here while it builds.
    request.connection.mockRejectedValue(new Error("no request yet"));
    await expect(NotFound()).rejects.toThrow("no request yet");
  });
});

const openLayout = (locale: string) =>
  LocaleLayout({ children: "page", params: Promise.resolve({ locale }) });
const NOT_FOUND = { digest: "NEXT_HTTP_ERROR_FALLBACK;404" };

describe("the language in the address", () => {
  it.each(Object.entries({ uz, en, ru }))("%s opens the page", async (locale, messages) => {
    request.locale = locale;
    const { props } = (await openLayout(locale)) as ReactElement<Record<string, unknown>>;
    expect(props).toMatchObject({ locale, messages, children: "page" });
  });

  it.each(["api", "old.php", "robots.txt", "EN", "Ru", "en-US", "de", "", "toString"])(
    "%j is refused",
    async (locale) => {
      await expect(openLayout(locale)).rejects.toMatchObject(NOT_FOUND);
    }
  );
});

describe("which file Next.js opens", () => {
  const routes = readdirSync("app", { recursive: true, encoding: "utf8" })
    .map((file) => `/${file.replaceAll("\\", "/")}`)
    .filter((file) => /\/(page|route)\.tsx?$/.test(file))
    .map((file) => file.replace(/\/(page|route)\.tsx?$/, "").replace(/\/\([^)]+\)/g, "") || "/");
  const sorted = getSortedRoutes(routes);

  const find = (path: string) => {
    for (const page of sorted) {
      const params = getRouteMatcher(getRouteRegex(page))(path);
      if (params) return { page, locale: params.locale };
    }
    return null;
  };

  // The middleware skips these, so nothing else checks the language.
  it.each([
    ["/old.php", "/[locale]", "old.php"],
    ["/api", "/[locale]", "api"],
    ["/api/login", "/[locale]/login", "api"],
    ["/api/dashboard", "/[locale]/dashboard", "api"],
    ["/api/admin", "/[locale]/admin", "api"],
  ])("%s is a page with a language that the layout refuses", async (path, page, locale) => {
    expect(find(path)).toEqual({ page, locale });
    await expect(openLayout(locale)).rejects.toMatchObject(NOT_FOUND);
  });

  it.each(["/unknown", "/en/unknown-page", "/ru/unknown-page", "/en/old.php"])(
    "%s has no page, and the 404 page gets its language",
    async (path) => {
      const { headers } = await middleware(new NextRequest(`http://localhost:3000${path}`));
      const rewritten = headers.get("x-middleware-rewrite");
      expect(find(rewritten ? new URL(rewritten).pathname : path)).toBeNull();
      expect(headers.get(`x-middleware-request-${LANGUAGE_HEADER}`)).toBe(
        /^\/(en|ru)\//.exec(path)?.[1] ?? "uz"
      );
    }
  );

  it("still opens every real API route", () => {
    const api = routes.filter((route) => route.startsWith("/api/"));
    expect(api.length).toBeGreaterThan(0);
    for (const route of api) {
      expect(find(route.replace("[...nextauth]", "csrf").replace(/\[\w+\]/g, "x"))?.page).toBe(route);
    }
  });
});
