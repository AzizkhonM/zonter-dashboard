/** Cyrillic letters of Russian, Uzbek and the other languages of the region. */
const LATIN: Record<string, string> = {
  // Russian and shared
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "yo", ж: "zh",
  з: "z", и: "i", й: "y", к: "k", л: "l", м: "m", н: "n", о: "o",
  п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "kh", ц: "ts",
  ч: "ch", ш: "sh", щ: "shch", ъ: "", ы: "y", ь: "", э: "e", ю: "yu",
  я: "ya",
  // Uzbek
  ў: "o", қ: "q", ғ: "g", ҳ: "h",
  // Kazakh, Kyrgyz, Tajik and Belarusian
  ә: "a", і: "i", ң: "ng", ө: "o", ұ: "u", ү: "u", һ: "h", ӣ: "i",
  ӯ: "u", ҷ: "j",
};

/**
 * The web address part for an organization name, or "" if the name has no
 * usable character. The country is the application's code, such as "UZ": it
 * only decides how to write ў, which is "u" in Belarusian and "o" in Uzbek.
 */
export function createSlugBase(name: string, country?: string | null) {
  return name
    // First, because removing the accents below would turn й into и and ў into у.
    .normalize("NFC")
    .replace(/\p{Script=Cyrillic}/gu, (character) => {
      const letter = character.toLowerCase();
      if (letter === "ў" && country === "BY") return "u";
      return LATIN[letter] ?? character;
    })
    .normalize("NFKD")
    .toLowerCase()
    .trim()
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}
