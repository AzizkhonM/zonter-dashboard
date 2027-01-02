import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SignJWT, UnsecuredJWT } from "jose";
import { NextRequest, NextResponse } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { POST as login } from "@/app/api/auth/login/route";
import { POST as logout } from "@/app/api/auth/logout/route";
import { GET as me } from "@/app/api/auth/me/route";
import { POST as otpExpiry } from "@/app/api/auth/otp-expiry/route";
import { POST as register } from "@/app/api/auth/register/route";
import { POST as resend } from "@/app/api/auth/resend-otp/route";
import { POST as verify } from "@/app/api/auth/verify/route";
import { checkAccount } from "@/lib/account-access";
import { signToken, verifyToken } from "@/lib/jwt";
import { deriveKey, rememberRegistration } from "@/lib/pending-registration";
import { AGE_POLICY, type AgeConsent } from "@/lib/policy-acceptance";
import middleware from "@/middleware";
import { cookieJar } from "../support/doubles";
import {
  createCode,
  createUser,
  keepRegistration,
  PASSWORD,
  post,
  sessionCookie,
  logoutRequest,
  startRegistration,
} from "../support/helpers";

// Google sign-in is covered in google.test.ts and authjs.test.ts.

const email = "player@zonter.test";
const code = "123456";

const visit = (path: string, token = "not-a-token") =>
  middleware(
    new NextRequest(`http://localhost:3000${path}`, {
      headers: token ? { cookie: `token=${token}` } : {},
    })
  );

const signsIn = {
  login: async () => {
    await createUser();
    return login(post({ email, password: PASSWORD }));
  },
  "email verification": async () => {
    await startRegistration(await createUser({ isActive: false }));
    await createCode(email, code);
    return verify(post({ email, code }));
  },
};
const signsOut = {
  logout: () => logout(logoutRequest()),
  "a bad cookie on a public page": () => visit("/organization/abc"),
  "a bad cookie on a protected page": () => visit("/dashboard"),
};

const cookiesNamed = (response: Response, name: string) =>
  response.headers.getSetCookie().filter((cookie) => cookie.startsWith(`${name}=`));

/** NODE_ENV and the attribute it must give. Unknown values must stay safe. */
const environments = [
  ["production", " Secure;"],
  ["test", " Secure;"],
  ["staging", " Secure;"],
  ["Development", " Secure;"],
  ["", " Secure;"],
  [undefined, " Secure;"],
  ["development", ""],
] as const;

afterEach(() => vi.unstubAllEnvs());

describe.each(environments)("with NODE_ENV %j", (environment, secure) => {
  // The whole header is compared, so an added Max-Age, Expires or Domain fails.
  it.each(Object.entries(signsIn))("%s sets one exact cookie", async (_, act) => {
    vi.stubEnv("NODE_ENV", environment);
    const response = await act();
    expect(response.status).toBe(200);
    expect(cookiesNamed(response, "token")).toEqual([
      expect.stringMatching(
        new RegExp(
          `^token=[\\w-]+\\.[\\w-]+\\.[\\w-]+; Path=/;${secure} HttpOnly; SameSite=lax$`
        )
      ),
    ]);
  });

  it.each(Object.entries(signsOut))("%s expires that same cookie", async (_, act) => {
    vi.stubEnv("NODE_ENV", environment);
    expect(cookiesNamed(await act(), "token")).toEqual([
      `token=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT;${secure} HttpOnly; SameSite=lax`,
    ]);
  });
});

describe("the registration cookie", () => {
  const PENDING = "pending_registration";
  const body = { email, password: PASSWORD, name: "New Player", locale: "en", ageConfirmed: true };

  it.each(environments)("with NODE_ENV %j has exact settings", async (environment, secure) => {
    vi.stubEnv("NODE_ENV", environment);
    const registered = await register(post(body));
    expect(registered.headers.getSetCookie()).toEqual([
      expect.stringMatching(
        new RegExp(
          `^${PENDING}=[\\w-]+\\.[\\w-]+\\.[\\w-]+; Path=/api/auth; Expires=[^;]+; Max-Age=3600;${secure} HttpOnly; SameSite=lax$`
        )
      ),
    ]);

    keepRegistration(registered);
    await createCode(email, code);
    const verified = await verify(post({ email, code }));
    expect(verified.status).toBe(200);
    // It may belong to a newer registration by now: see pending-cookie.test.ts.
    expect(cookiesNamed(verified, PENDING)).toEqual([]);
  });

  const ageConsent: AgeConsent = { version: AGE_POLICY.version, locale: "en" };

  async function pendingToken(user: { id: string; password: string }, consent?: AgeConsent) {
    const response = NextResponse.json({});
    await rememberRegistration(response, user, consent);
    return response.cookies.get(PENDING)!.value;
  }

  it("is never accepted as a login", async () => {
    // An active administrator would be the worst case.
    const token = await pendingToken(await createUser({ role: "SUPER_ADMIN" }));
    await expect(verifyToken(token)).rejects.toThrow("signature verification failed");

    cookieJar.set("token", token);
    expect(await checkAccount()).toEqual({ status: "invalid-session", session: null });
    expect((await me()).status).toBe(401);
    for (const path of ["/dashboard", "/admin"]) {
      const response = await visit(path, token);
      expect(response.headers.get("location")).toMatch(/\/uz\/login$/);
      expect(sessionCookie(response)?.value).toBe("");
    }
  });

  it("contains only the account id and a keyed fingerprint", async () => {
    const user = await createUser({ isActive: false });
    const payload = JSON.parse(
      Buffer.from((await pendingToken(user)).split(".")[1], "base64url").toString()
    );
    expect(payload).toEqual({
      sub: user.id,
      aud: "pending-registration",
      registration: expect.stringMatching(/^[0-9a-f]{64}$/),
      iat: expect.any(Number),
      exp: payload.iat + 3600,
    });
  });

  it("contains the age consent only if a registration passes it", async () => {
    const user = await createUser({ isActive: false });
    const payload = JSON.parse(
      Buffer.from((await pendingToken(user, ageConsent)).split(".")[1], "base64url").toString()
    );
    expect(payload).toMatchObject({ sub: user.id, ageConsent });
  });

  it("is refused unless we signed it for this account and it is still valid", async () => {
    const user = await createUser({ isActive: false });
    const other = await createUser({ email: "other@zonter.test", isActive: false });
    await createCode(email, code);
    const good = await pendingToken(user, ageConsent);
    const [header, payload, signature] = good.split(".");
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    const sign = (change: object, key: Uint8Array, alg = "HS256") =>
      new SignJWT({ ...claims, ...change }).setProtectedHeader({ alg }).sign(key);
    const rightKey = deriveKey("pending-registration");
    const loginKey = new TextEncoder().encode(process.env.JWT_SECRET);
    const past = Math.floor(Date.now() / 1000) - 60;

    const refused = {
      "a login token": await signToken({ userId: user.id, role: "USER" }),
      "the login key": await sign({}, loginKey),
      "another key": await sign({}, deriveKey("something-else")),
      "no signature": new UnsecuredJWT(claims).encode(),
      "a changed account": [
        header,
        Buffer.from(JSON.stringify({ ...claims, sub: other.id })).toString("base64url"),
        signature,
      ].join("."),
      "another algorithm": await sign({}, Buffer.concat([rightKey, rightKey]), "HS512"),
      expired: await sign({ exp: past }, rightKey),
      "no expiry": await sign({ exp: undefined }, rightKey),
      "another audience": await sign({ aud: "session" }, rightKey),
      "another account": await pendingToken(other, ageConsent),
      "an old password": await pendingToken({ ...user, password: "old" }, ageConsent),
      nonsense: "not-a-token",
    };
    for (const [name, token] of Object.entries(refused)) {
      cookieJar.set(PENDING, token);
      for (const route of [verify, resend, otpExpiry]) {
        const response = await route(post({ email, code }));
        expect(response.status, name).toBe(401);
        expect(await response.json(), name).toEqual({ error: "REGISTRATION_SESSION_EXPIRED" });
        expect(response.headers.getSetCookie(), name).toEqual([]);
      }
    }

    cookieJar.set(PENDING, good);
    expect((await verify(post({ email, code }))).status).toBe(200);
  });
});

describe("the language cookie", () => {
  it("is not affected when the login cookie is cleared", async () => {
    const without = cookiesNamed(await visit("/en", ""), "NEXT_LOCALE");
    expect(without).toEqual([expect.stringMatching(/^NEXT_LOCALE=en;/)]);
    expect(without[0]).not.toMatch(/HttpOnly|Secure/i);

    const response = await visit("/en");
    expect(cookiesNamed(response, "NEXT_LOCALE")).toEqual(without);
    expect(response.headers.getSetCookie()).toHaveLength(2);
  });

  it("is not affected by logout", async () => {
    expect((await logout(logoutRequest())).headers.getSetCookie()).toHaveLength(1);
  });
});

describe("the source code", () => {
  it("changes the login cookie only through lib/session-cookie.ts", () => {
    const files = ["app", "components", "i18n", "lib"].flatMap((folder) =>
      readdirSync(folder, { recursive: true, encoding: "utf8" })
        .filter((file) => /\.tsx?$/.test(file))
        .map((file) => join(folder, file).replaceAll("\\", "/"))
    );
    const writers = [...files, "auth.ts", "middleware.ts"].filter((file) =>
      /cookie\w*(\(\)\))?\s*\.\s*(set|delete)\s*\(|\.(set|delete)\(\s*["'`]token["'`]|document\.cookie|set-cookie/i.test(
        readFileSync(file, "utf8")
      )
    );
    expect(writers).toEqual(["lib/session-cookie.ts"]);
  });
});
