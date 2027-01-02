import { NextIntlClientProvider } from "next-intl";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import ModelCredit from "@/components/landing/ModelCredit";
import en from "@/messages/en.json";
import ru from "@/messages/ru.json";
import uz from "@/messages/uz.json";

// The CC BY 4.0 license of the 3D model requires this credit.
describe.each(Object.entries({ en, ru, uz }))("3D model credit in %s", (locale, messages) => {
  const html = renderToStaticMarkup(
    createElement(NextIntlClientProvider, { locale, messages } as never, createElement(ModelCredit)),
  );

  it("names the model, its creator and the license", () => {
    const text = html.replace(/<[^>]+>/g, "");
    for (const part of ["C4 bomb | CS2", "Alex (alyax)", "CC BY 4.0"]) expect(text).toContain(part);
  });

  it("links safely to the model and the license", () => {
    const links = html.match(/<a [^>]+>/g) ?? [];
    expect(links.map((link) => /href="([^"]+)"/.exec(link)?.[1])).toEqual([
      "https://sketchfab.com/3d-models/c4-bomb-cs2-c949973ab2b5447bbd5f9ec6b6f6322e",
      "https://creativecommons.org/licenses/by/4.0/",
    ]);
    for (const link of links) expect(link).toContain('rel="noopener noreferrer"');
  });
});
