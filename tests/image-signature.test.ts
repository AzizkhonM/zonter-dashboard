import { describe, expect, it } from "vitest";
import { hasImageSignature, IMAGE_TYPES } from "@/lib/image-signature";

const bytes = (text: string) => Uint8Array.from(text, (character) => character.charCodeAt(0));

const starts = {
  "image/png": "\x89PNG\r\n\x1a\n",
  "image/jpeg": "\xff\xd8\xff",
  "image/webp": "RIFF\x24\x00\x00\x00WEBP",
};

describe.each(IMAGE_TYPES)("%s", (type) => {
  it("is recognized by its first bytes", () => {
    expect(hasImageSignature(bytes(starts[type]), type)).toBe(true);
    expect(hasImageSignature(bytes(`${starts[type]}anything`), type)).toBe(true);
  });

  it("is not any other type", () => {
    for (const other of IMAGE_TYPES) {
      expect(hasImageSignature(bytes(starts[type]), other)).toBe(other === type);
    }
  });

  it("needs every byte, at the right place", () => {
    const start = starts[type];
    for (let index = 0; index < start.length; index++) {
      const isSize = type === "image/webp" && index >= 4 && index < 8;
      const changed = `${start.slice(0, index)}\x01${start.slice(index + 1)}`;
      expect(hasImageSignature(bytes(changed), type), `byte ${index}`).toBe(isSize);
      expect(hasImageSignature(bytes(start.slice(0, index)), type)).toBe(false);
    }
    expect(hasImageSignature(bytes(` ${start}`), type)).toBe(false);
  });

  it.each(["", "GIF89a", "BM", "<svg xmlns=", "<!DOCTYPE html>", "%PDF-1.7", "RIFF\x24\x00\x00\x00WAVE", "PNG"])(
    "is not %j",
    (content) => expect(hasImageSignature(bytes(content), type)).toBe(false)
  );
});
