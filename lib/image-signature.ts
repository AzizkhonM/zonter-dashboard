export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;

export type ImageType = (typeof IMAGE_TYPES)[number];

/** The bytes each format must have, and where they start. */
const SIGNATURES: Record<ImageType, { at: number; bytes: number[] }[]> = {
  "image/png": [
    { at: 0, bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  ],
  "image/jpeg": [{ at: 0, bytes: [0xff, 0xd8, 0xff] }],
  // "RIFF", four bytes with the file size, then "WEBP".
  "image/webp": [
    { at: 0, bytes: [0x52, 0x49, 0x46, 0x46] },
    { at: 8, bytes: [0x57, 0x45, 0x42, 0x50] },
  ],
};

/**
 * Whether a file really starts like the image type it claims to be. The browser
 * chooses the claimed type from the file name, and anybody can send another one.
 */
export function hasImageSignature(content: Uint8Array, type: ImageType) {
  return SIGNATURES[type].every(({ at, bytes }) =>
    bytes.every((byte, index) => content[at + index] === byte),
  );
}
