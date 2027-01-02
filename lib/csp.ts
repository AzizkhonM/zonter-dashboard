/**
 * The full Content Security Policy that ZONTER may enforce later. For now
 * browsers only report what it would block, and only on Vercel Preview. The
 * enforced policy is the short one in next.config.ts. It must stay there:
 * Next.js would prefer an enforced policy set by the middleware and then miss
 * the nonce below.
 */
export const CSP_REPORT_ONLY = "Content-Security-Policy-Report-Only";

/** Any other or missing value, also in Production, means off. */
export const isCspReportOnly = () => process.env.VERCEL_ENV === "preview";

/** 128 random bits. Must be new for every page request. */
export function createNonce() {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
}

/** Where the organization logos come from, or null if it cannot be used. */
function logoOrigin() {
  try {
    const { protocol, hostname, origin } = new URL(process.env.NEXT_PUBLIC_R2_PUBLIC_URL ?? "");
    // A URL may contain "*", ";" or ",", which have a meaning in a policy.
    const isPlain = /^[a-z0-9.-]+$/.test(hostname);
    return /^https?:$/.test(protocol) && isPlain ? origin : null;
  } catch {
    return null;
  }
}

export function buildCsp(nonce: string) {
  return [
    "default-src 'self'",
    // Next.js reads the nonce from the first directive that starts with
    // "script-src", so never put script-src-elem or script-src-attr before it.
    `script-src 'self' 'nonce-${nonce}'`,
    // Temporary: many components have <style> and style={}. Injected styles are
    // therefore not blocked. A nonce here would switch 'unsafe-inline' off.
    "style-src 'self' 'unsafe-inline'",
    // blob: shows a chosen logo before its upload, and the 3D model's images.
    ["img-src 'self' blob:", logoOrigin()].filter(Boolean).join(" "),
    "connect-src 'self' blob:",
    "worker-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}
