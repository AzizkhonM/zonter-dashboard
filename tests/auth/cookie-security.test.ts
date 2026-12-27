import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { POST as login } from "@/app/api/auth/login/route";
import { POST as logout } from "@/app/api/auth/logout/route";
import { POST as verify } from "@/app/api/auth/verify/route";
import middleware from "@/middleware";
import { createCode, createUser, PASSWORD, post } from "../support/helpers";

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
    await createUser({ isActive: false });
    await createCode(email, code);
    return verify(post({ email, code }));
  },
};
const signsOut = {
  logout: () => logout(),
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
    expect((await logout()).headers.getSetCookie()).toHaveLength(1);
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
