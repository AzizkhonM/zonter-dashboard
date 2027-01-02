import { describe, expect, it } from "vitest";
import { cisCountryOptions } from "@/lib/organization-options";
import { createSlugBase } from "@/lib/organization-slug";

/** The rule before Cyrillic was supported. Other names must never differ. */
const oldRule = (name: string) =>
  name
    .normalize("NFKD")
    .toLowerCase()
    .trim()
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

// Written out again on purpose, so a slip in the helper is noticed.
const letters = `
  а a, б b, в v, г g, д d, е e, ё yo, ж zh, з z, и i, й y, к k, л l, м m, н n, о o, п p, р r,
  с s, т t, у u, ф f, х kh, ц ts, ч ch, ш sh, щ shch, ъ, ы y, ь, э e, ю yu, я ya,
  ў o, қ q, ғ g, ҳ h,
  ә a, і i, ң ng, ө o, ұ u, ү u, һ h, ӣ i, ӯ u, ҷ j`
  .split(",")
  .map((pair) => pair.trim().split(" "))
  .map(([letter, latin = ""]) => [letter, latin]);

describe("the letters", () => {
  it("are complete", () => {
    expect(letters).toHaveLength(33 + 4 + 10);
    expect(new Set(letters.map(([letter]) => letter)).size).toBe(47);
  });

  // Between two Latin letters, so a lost letter would show as a hyphen.
  it.each(letters)("%s becomes '%s', small, capital and in two parts", (letter, latin) => {
    for (const form of [letter, letter.toUpperCase()]) {
      expect(createSlugBase(`x${form}x`)).toBe(`x${latin}x`);
      expect(createSlugBase(`x${form.normalize("NFD")}x`)).toBe(`x${latin}x`);
    }
  });
});

describe("names", () => {
  it.each([
    // Russian
    ["Клуб", "klub"],
    ["Лига Студентов", "liga-studentov"],
    ["Новый Клуб", "novyy-klub"],
    ["Объединение Юных Ёлок", "obedinenie-yunykh-yolok"],
    ["ЧЕМПИОНАТ ЩУКИНО", "chempionat-shchukino"],
    // Uzbek
    ["Тошкент Давлат Университети", "toshkent-davlat-universiteti"],
    ["Ўзбекистон", "ozbekiston"],
    ["Қўқон Ғалаба Ҳамкор", "qoqon-galaba-hamkor"],
    ["Йошлар Иттифоқи", "yoshlar-ittifoqi"],
    ["Санъат ва Маданият", "sanat-va-madaniyat"],
    // Kazakh, Kyrgyz, Tajik
    ["Әділет", "adilet"],
    ["Жеңіс Ұлы Күн", "zhengis-uly-kun"],
    ["Өнөр", "onor"],
    ["Тоҷикӣ Нӯр", "tojiki-nur"],
    // Mixed, digits, punctuation, spaces
    ["CS2 Клуб", "cs2-klub"],
    ["Tashkent Клуб", "tashkent-klub"],
    ["Школа №5", "shkola-no5"],
    ["Клуб 2026!", "klub-2026"],
    ["ООО «Ромашка» & Ко.", "ooo-romashka-ko"],
    ["  Клуб \t - -- Один_Два/Три  ", "klub-odin-dva-tri"],
    ["---Клуб---", "klub"],
  ])("%j becomes %s", (name, slug) => {
    expect(createSlugBase(name)).toBe(slug);
    expect(createSlugBase(name)).toBe(slug); // The same every time.
    expect(createSlugBase(name.normalize("NFD"))).toBe(slug);
    expect(createSlugBase(slug)).toBe(slug);
  });

  it.each(["", "   ", "★★★", "!!!", "ЪЬЪ", "株式会社"])("%j has nothing usable", (name) => {
    expect(createSlugBase(name)).toBe("");
  });
});

describe("ў", () => {
  it("is u only for the stored code of Belarus", () => {
    expect(cisCountryOptions.map(({ value }) => value)).toEqual(
      expect.arrayContaining(["UZ", "BY"])
    );
    for (const { value } of cisCountryOptions) {
      expect(createSlugBase("Ўў", value)).toBe(value === "BY" ? "uu" : "oo");
    }
    expect(createSlugBase("Слоўнік".normalize("NFD"), "BY")).toBe("slounik");
  });

  it.each([undefined, null, "", "by", "Belarus", "Uzbekistan"])("is o for country %j", (country) => {
    expect(createSlugBase("Ўзбекистон", country)).toBe("ozbekiston");
  });

  it("is the only letter the country changes", () => {
    const others = letters.map(([letter]) => letter).filter((letter) => letter !== "ў").join("");
    expect(createSlugBase(others, "BY")).toBe(createSlugBase(others, "UZ"));
  });
});

describe("names without Cyrillic", () => {
  it.each([
    ["Tashkent Esports", "tashkent-esports"],
    ["Oʻzbekiston", "o-zbekiston"],
    ["O‘zbekiston", "o-zbekiston"],
    ["O'zbekiston", "o-zbekiston"],
    ["Café Zürich", "cafe-zurich"],
    ["Cafe\u0301", "cafe"],
    ["İstanbul Ağ", "istanbul-ag"],
    ["  A & B -- C_D  ", "a-b-c-d"],
    ["Ｆｕｌｌ №5 ½", "full-no5-1-2"],
    ["2026", "2026"],
  ])("%j is still %s", (name, slug) => {
    expect(createSlugBase(name)).toBe(slug);
    expect(createSlugBase(name, "BY")).toBe(slug);
    expect(oldRule(name)).toBe(slug);
  });

  it("follow the old rule for every other character", () => {
    const different: string[] = [];
    for (let code = 0; code <= 0xffff; code++) {
      const character = String.fromCharCode(code);
      if (/\p{Script=Cyrillic}/u.test(character)) continue;
      const name = `Ab${character}Cd`;
      if (createSlugBase(name) !== oldRule(name)) different.push(code.toString(16));
    }
    expect(different).toEqual([]);
  });
});
