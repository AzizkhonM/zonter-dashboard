import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import { POST as logout } from "@/app/api/auth/logout/route";
import { GET as me } from "@/app/api/auth/me/route";
import { signToken } from "@/lib/jwt";
import middleware from "@/middleware";
import { cookieJar } from "../support/doubles";
import { logoutRequest, createUser, sessionCookie, signTestToken } from "../support/helpers";

const user = { userId: "user-1", role: "USER" } as const;
const admin = { userId: "admin-1", role: "SUPER_ADMIN" } as const;

async function visit(path: string, token?: string) {
  const response = await middleware(
    new NextRequest(`http://localhost:3000${path}`, {
      headers: token ? { cookie: `token=${token}` } : {},
    })
  );
  const location = response.headers.get("location");
  return {
    redirect: location && new URL(location).pathname,
    clearsCookie: sessionCookie(response)?.value === "",
  };
}

const badTokens = {
  invalid: async () => "not-a-token",
  expired: () => signTestToken(user, { expiresAt: Date.now() - 60_000 }),
  "wrongly signed": () => signTestToken(user, { secret: "another-secret" }),
};
const badKinds = Object.keys(badTokens) as (keyof typeof badTokens)[];
const publicPages = ["/", "/en", "/ru", "/organization/abc"];
const authPages = ["/login", "/en/login", "/register", "/ru/register/verify"];

describe("pages without a cookie", () => {
  it.each([...publicPages, ...authPages])("%s is open", async (path) => {
    expect((await visit(path)).redirect).toBeNull();
  });

  it.each([
    ["/dashboard", "/uz/login"],
    ["/en/dashboard/profile", "/en/login"],
    ["/ru/admin", "/ru/login"],
  ])("%s asks the visitor to log in", async (path, target) => {
    expect((await visit(path)).redirect).toBe(target);
  });
});

describe("pages with a valid cookie", () => {
  it("lets a user open public pages and the dashboard, but not admin", async () => {
    const token = await signToken(user);
    expect((await visit("/", token)).redirect).toBeNull();
    expect((await visit("/dashboard", token)).redirect).toBeNull();
    expect((await visit("/admin", token)).redirect).toBe("/uz/dashboard");
    expect((await visit("/login", token)).redirect).toBe("/uz/dashboard");
  });

  it.each([...publicPages, "/dashboard", "/admin", "/login"])(
    "%s never clears it",
    async (path) => {
      for (const session of [user, admin]) {
        const { clearsCookie } = await visit(path, await signToken(session));
        expect(clearsCookie).toBe(false);
      }
    }
  );

  it("lets an administrator open admin, but not the user dashboard", async () => {
    const token = await signToken(admin);
    expect((await visit("/admin", token)).redirect).toBeNull();
    expect((await visit("/dashboard", token)).redirect).toBe("/uz/admin");
    expect((await visit("/en/login", token)).redirect).toBe("/en/admin");
  });
});

describe.each(badKinds)("pages with an %s cookie", (kind) => {
  it.each([
    ["/dashboard", "/uz/login"],
    ["/en/dashboard", "/en/login"],
    ["/ru/admin", "/ru/login"],
  ])("protected page %s asks for login and clears the cookie", async (path, target) => {
    expect(await visit(path, await badTokens[kind]())).toEqual({
      redirect: target,
      clearsCookie: true,
    });
  });

  it.each([...publicPages, ...authPages])(
    "page %s stays open and clears the cookie",
    async (path) => {
      expect(await visit(path, await badTokens[kind]())).toEqual({
        redirect: null,
        clearsCookie: true,
      });
    }
  );
});

describe("the session itself", () => {
  it("lasts seven days", async () => {
    const [, body] = (await signToken(user)).split(".");
    const { iat, exp } = JSON.parse(Buffer.from(body, "base64url").toString());
    expect(exp - iat).toBe(7 * 24 * 60 * 60);
  });

  it("/api/auth/me returns the user without the password", async () => {
    const { id, email } = await createUser();
    cookieJar.set("token", await signToken({ userId: id, role: "USER" }));
    const response = await me();
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.user).toMatchObject({ id, email, role: "USER" });
    expect(body.user).not.toHaveProperty("password");
  });

  it("/api/auth/me answers 401 without a cookie", async () => {
    expect((await me()).status).toBe(401);
  });

  it.each(badKinds)("/api/auth/me answers 401 for an %s cookie", async (kind) => {
    cookieJar.set("token", await badTokens[kind]());
    expect((await me()).status).toBe(401);
  });

  it.each(["cross-site", "same-site", "none", "", "Same-Origin", "other"])(
    "logout refuses a request marked %j and keeps the user signed in",
    async (site) => {
      const response = await logout(logoutRequest(site));
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "FORBIDDEN" });
      expect(response.headers.getSetCookie()).toEqual([]);
    }
  );

  it.each(["same-origin", undefined])(
    "logout accepts a request marked %j",
    async (site) => {
      const response = await logout(logoutRequest(site));
      expect(response.status).toBe(200);
      expect(sessionCookie(response)?.value).toBe("");
    }
  );

  it("logout clears the cookie", async () => {
    const response = await logout(logoutRequest());
    expect(sessionCookie(response)).toEqual({
      name: "token",
      value: "",
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      path: "/",
      expires: new Date(0),
    });
  });
});
