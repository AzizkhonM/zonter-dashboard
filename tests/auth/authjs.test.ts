import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "@/app/api/auth/[...nextauth]/route";
import { verifyToken } from "@/lib/jwt";
import { prisma } from "@/lib/prisma";
import { cookieJar, fetchDouble } from "../support/doubles";
import { confirmAge } from "../support/google";
import { createUser } from "../support/helpers";
import { captureLogs, expectNoneOf } from "../support/logs";

// Runs the real Auth.js with our real configuration. Google is replaced by the
// made-up answers below, and real network connections are blocked.
vi.mock("next/headers", async () => {
  const { cookieJar } = await import("../support/doubles");
  return { cookies: async () => cookieJar, headers: async () => new Headers() };
});

const origin = "http://localhost:3000";
const google = "https://accounts.google.com";
const tokenEndpoint = "https://oauth2.googleapis.com/token";
const email = "google-player@zonter.test";
const authCode = "private-authorization-code";
const accessToken = "private-access-token";

const discovery = {
  issuer: google,
  authorization_endpoint: `${google}/o/oauth2/v2/auth`,
  token_endpoint: tokenEndpoint,
  userinfo_endpoint: "https://openidconnect.googleapis.com/v1/userinfo",
  jwks_uri: "https://www.googleapis.com/oauth2/v3/certs",
  id_token_signing_alg_values_supported: ["RS256"],
  code_challenge_methods_supported: ["plain", "S256"],
};

/**
 * The signature is fake on purpose. This is the direct Authorization Code Flow:
 * our server gets the token from Google itself, over HTTPS. OpenID Connect Core
 * 3.1.3.7 lets TLS server validation replace the signature check there, and
 * Auth.js relies on that. It still checks the claims. A token from any other
 * source, such as the browser, would need its signature verified.
 */
function idToken(claims: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return [
    encode({ alg: "RS256", typ: "JWT" }),
    encode({
      iss: google,
      aud: process.env.GOOGLE_CLIENT_ID,
      sub: "google-1",
      iat: now,
      exp: now + 3600,
      email,
      email_verified: true,
      name: "Google Player",
      ...claims,
    }),
    Buffer.from("signature").toString("base64url"),
  ].join(".");
}

const tokenAnswer = (claims?: Record<string, unknown>) =>
  Response.json({
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: 3600,
    id_token: idToken(claims),
  });

let answerTokenRequest: () => Response;
let tokenRequest: { body: URLSearchParams } | undefined;
let browserCookies: Map<string, string>;

beforeEach(() => {
  answerTokenRequest = () => tokenAnswer();
  tokenRequest = undefined;
  browserCookies = new Map();
  fetchDouble.mockImplementation(async (input, init) => {
    const url = String(input);
    if (url === `${google}/.well-known/openid-configuration`) {
      return Response.json(discovery);
    }
    if (url === tokenEndpoint) {
      tokenRequest = { body: new URLSearchParams(String(init?.body)) };
      return answerTokenRequest();
    }
    throw new Error("Unexpected outgoing request in tests.");
  });
});

afterEach(() => vi.unstubAllEnvs());

/** Sends a request the way a browser would, keeping the cookies it receives. */
async function browse(path: string, form?: Record<string, string>) {
  const request = new NextRequest(`${origin}/api/auth${path}`, {
    method: form ? "POST" : "GET",
    headers: {
      cookie: [...browserCookies].map(([name, value]) => `${name}=${value}`).join("; "),
      // Sent by signIn() in next-auth/react.
      ...(form && {
        "content-type": "application/x-www-form-urlencoded",
        "x-auth-return-redirect": "1",
      }),
    },
    body: form && new URLSearchParams(form).toString(),
  });
  const response = await (form ? POST : GET)(request);
  for (const cookie of response.headers.getSetCookie()) {
    const [name, ...rest] = cookie.split(";")[0].split("=");
    const value = rest.join("=");
    if (value) browserCookies.set(name, value);
    else browserCookies.delete(name);
  }
  return response;
}

async function startSignIn(from = "/login") {
  const { csrfToken } = await (await browse("/csrf")).json();
  const response = await browse("/signin/google", { csrfToken, callbackUrl: from });
  const { url } = await response.json();
  return { response, url: new URL(url) };
}

function returnFromGoogle(query = `code=${authCode}`) {
  // Next.js gives our own code the same cookies through cookies().
  for (const [name, value] of browserCookies) {
    cookieJar.set(name, decodeURIComponent(value));
  }
  return browse(`/callback/google?${query}`);
}

async function expectNobodySignedIn(response: Response) {
  expect(response.headers.get("location")).toMatch(
    new RegExp(`^${origin}/api/auth/(error|signin)\\?`)
  );
  expect(cookieJar.get("token")).toBeUndefined();
  expect(await prisma.user.count()).toBe(0);
}

describe("starting Google sign-in", () => {
  it("sends the browser to Google with our address and PKCE protection", async () => {
    const { response, url } = await startSignIn();

    expect(url.origin + url.pathname).toBe(discovery.authorization_endpoint);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      response_type: "code",
      client_id: process.env.GOOGLE_CLIENT_ID,
      redirect_uri: `${origin}/api/auth/callback/google`,
      code_challenge: expect.stringMatching(/^[\w-]{43}$/),
      code_challenge_method: "S256",
    });
    const pkce = response.headers
      .getSetCookie()
      .find((cookie) => cookie.startsWith("authjs.pkce.code_verifier="));
    expect(pkce).toMatch(/; HttpOnly/i);
    expect(pkce).toMatch(/; SameSite=Lax/i);
  });

  it("does not go to Google without a valid CSRF token", async () => {
    await browse("/csrf");
    const response = await browse("/signin/google", { csrfToken: "forged" });
    expect((await response.json()).url).not.toContain(google);
    expect(fetchDouble).not.toHaveBeenCalled();
  });
});

// Auth.js follows the scheme of AUTH_URL. Our own cookie settings must not
// change that.
describe.each(["production", "development"])("Auth.js cookies in %s", (environment) => {
  it.each([
    ["http", "", "", false],
    ["https", "__Host-", "__Secure-", true],
  ])("keep their own names and settings over %s", async (scheme, host, prefix, secure) => {
    vi.stubEnv("NODE_ENV", environment);
    vi.stubEnv("AUTH_URL", `${scheme}://localhost:3000`);
    const { response } = await startSignIn();
    expect([...browserCookies.keys()].sort()).toEqual(
      [
        `${host}authjs.csrf-token`,
        `${prefix}authjs.callback-url`,
        `${prefix}authjs.pkce.code_verifier`,
      ].sort()
    );

    const cookies = response.headers.getSetCookie();
    expect(cookies.length).toBeGreaterThan(0);
    for (const cookie of cookies) {
      expect(cookie).toMatch(/; Path=\/;/);
      expect(cookie).toMatch(/; HttpOnly;/);
      expect(cookie).toMatch(/; SameSite=Lax/i);
      expect(/; Secure/.test(cookie)).toBe(secure);
    }
  });
});

describe("returning from Google", () => {
  it("asks for the age, then creates the user and our session cookie", async () => {
    await startSignIn();
    const response = await returnFromGoogle();

    expect(response.headers.get("location")).toBe(`${origin}/register/google`);
    expect(await prisma.user.count()).toBe(0);
    expect(cookieJar.get("token")?.value).toBeFalsy();
    // Auth.js does not sign anybody in by itself either.
    expect([...browserCookies.keys()].join()).not.toContain("session-token");

    expect((await confirmAge()).status).toBe(200);
    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    expect(user).toMatchObject({ isActive: true, authProvider: "GOOGLE" });
    expect(await verifyToken(cookieJar.get("token")!.value)).toMatchObject({
      userId: user.id,
      role: "USER",
    });
    expect(cookieJar.values.get("token")!.options).toEqual({
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      path: "/",
    });
    expect(tokenRequest?.body.get("code")).toBe(authCode);
    expect(tokenRequest?.body.get("code_verifier")).toMatch(/^[\w-]{43}$/);
  });

  it.each([
    [`${origin}/login`, "/dashboard"],
    [`${origin}/en/login?step=verify`, "/en/dashboard"],
    [`${origin}/ru/register`, "/ru/dashboard"],
    ["https://evil.test/ru/login", "/dashboard"],
    [`${origin}@evil.test/ru/login`, "/dashboard"],
  ])("keeps the language of %s", async (from, destination) => {
    await createUser({ email });
    await startSignIn(from);
    const response = await returnFromGoogle();
    expect(response.headers.get("location")).toBe(origin + destination);
  });

  it.each([
    ["an email that is not verified", { email_verified: false }],
    ["no word on whether the email is verified", { email_verified: undefined }],
    ["a text instead of true", { email_verified: "true" }],
    ["no email", { email: undefined }],
    ["an empty email", { email: "" }],
  ])("is refused with %s", async (_, claims) => {
    answerTokenRequest = () => tokenAnswer(claims);
    await startSignIn();
    const response = await returnFromGoogle();
    expect(response.headers.get("location")).toBe(
      `${origin}/api/auth/error?error=AccessDenied`
    );
    await expectNobodySignedIn(response);
    expect(tokenRequest).toBeDefined();
  });

  it("cannot be repeated with the same browser cookies", async () => {
    await startSignIn();
    await returnFromGoogle();
    await confirmAge();
    cookieJar.values.clear();
    await prisma.user.deleteMany();
    await expectNobodySignedIn(await returnFromGoogle());
  });

  it.each([
    ["was not started in this browser", () => browserCookies.clear()],
    [
      "has a changed security cookie",
      () => browserCookies.set("authjs.pkce.code_verifier", "forged"),
    ],
  ])("is refused when it %s", async (_, tamper) => {
    await startSignIn();
    tamper();
    await expectNobodySignedIn(await returnFromGoogle());
    expect(tokenRequest).toBeUndefined();
  });

  it("is refused when the browser supplies its own identity token", async () => {
    await startSignIn();
    // The same request succeeds without id_token, as the first test shows.
    await expectNobodySignedIn(
      await returnFromGoogle(`code=${authCode}&id_token=${idToken()}`)
    );
    expect(tokenRequest).toBeUndefined();
  });

  it("is refused when the visitor cancels", async () => {
    await startSignIn();
    await expectNobodySignedIn(await returnFromGoogle("error=access_denied"));
  });

  it.each([
    ["another application", { aud: "another-client" }],
    ["another issuer", { iss: "https://evil.test" }],
    ["the past", { iat: 1_000, exp: 2_000 }],
  ])("is refused when the identity token is from %s", async (_, claims) => {
    answerTokenRequest = () => tokenAnswer(claims);
    await startSignIn();
    await expectNobodySignedIn(await returnFromGoogle());
    expect(tokenRequest).toBeDefined();
  });
});

describe("signing out through Auth.js", () => {
  it.each([`${origin}@evil.test/login`, "http://localhost:30001/login", "//evil.test"])(
    "does not lead to %s",
    async (callbackUrl) => {
      const page = await browse(`/signout?${new URLSearchParams({ callbackUrl })}`);
      const csrfToken = (await page.text()).match(/name="csrfToken" value="(\w+)"/)![1];
      const response = await browse("/signout", { csrfToken });
      expect((await response.json()).url).toBe(`${origin}/dashboard`);
    }
  );
});

describe("Auth.js errors", () => {
  it("are logged without codes, tokens, secrets or personal data", async () => {
    answerTokenRequest = () =>
      Response.json(
        { error: "invalid_grant", error_description: `${email} ${authCode}` },
        { status: 400 }
      );
    await startSignIn();
    const verifier = browserCookies.get("authjs.pkce.code_verifier")!;
    const logs = captureLogs();
    await expectNobodySignedIn(await returnFromGoogle());

    expect(logs.text()).toContain("AUTHJS_ERROR");
    expect(logs.text()).toContain("CallbackRouteError");
    expectNoneOf(logs.text(), {
      email,
      authCode,
      accessToken,
      verifier,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET!,
      authSecret: process.env.AUTH_SECRET!,
    });
  });

  describe("when the secret is missing", () => {
    async function withoutSecret() {
      vi.stubEnv("AUTH_SECRET", undefined);
      vi.stubEnv("NEXTAUTH_SECRET", undefined);
      vi.resetModules();
      return import("@/auth");
    }

    it("sign-in stops with a general message", async () => {
      const { handlers } = await withoutSecret();
      const logs = captureLogs();
      const response = await handlers.GET(
        new NextRequest(`${origin}/api/auth/callback/google?code=${authCode}`)
      );
      expect(response.status).toBe(500);
      expect(await response.text()).not.toMatch(/secret|private/i);
      expect(logs.text()).toContain("MissingSecret");
      expect(logs.text()).not.toContain(authCode);
      expect(fetchDouble).not.toHaveBeenCalled();
    });

    // Before next-auth beta.32, auth() returned an error object here, which looks
    // like a signed-in user to a simple check. ZONTER does not call auth() today.
    it("auth() reports nobody signed in", async () => {
      const { auth } = await withoutSecret();
      expect(await auth()).toBeNull();
    });
  });
});
