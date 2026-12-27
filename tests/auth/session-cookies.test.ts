import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";
import { POST as logout } from "@/app/api/auth/logout/route";
import { GET as me } from "@/app/api/auth/me/route";
import { signToken } from "@/lib/jwt";
import middleware from "@/middleware";
import { cookieJar } from "../support/doubles";
import { createUser, sessionCookie, signTestToken } from "../support/helpers";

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

describe("pages without a cookie", () => {
  it.each([...publicPages, "/login", "/register"])("%s is open", async (path) => {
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
    expect((await visit("/admin", token)).redirect).toBe("/uz/login");
    expect((await visit("/login", token)).redirect).toBe("/uz/dashboard");
  });

  it("lets an administrator open admin, but not the user dashboard", async () => {
    const token = await signToken(admin);
    expect((await visit("/admin", token)).redirect).toBeNull();
    expect((await visit("/dashboard", token)).redirect).toBe("/uz/login");
    expect((await visit("/en/login", token)).redirect).toBe("/en/admin");
  });
});

describe.each(badKinds)("pages with an %s cookie", (kind) => {
  it("protected pages ask for login and clear the cookie", async () => {
    expect(await visit("/en/dashboard", await badTokens[kind]())).toEqual({
      redirect: "/en/login",
      clearsCookie: true,
    });
  });

  it.each(publicPages)(
    "KNOWN ISSUE SES-01: public page %s redirects to login",
    async (path) => {
      const { redirect } = await visit(path, await badTokens[kind]());
      expect(redirect).toMatch(/^\/(uz|en|ru)\/login$/);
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

  it("logout clears the cookie", async () => {
    const response = await logout();
    expect(sessionCookie(response)).toMatchObject({ value: "", path: "/" });
  });

  it("KNOWN ISSUE SEC-04: /api/auth/me logs the session token", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const token = await signToken(user);
    cookieJar.set("token", token);
    await me();
    const logged = log.mock.calls.flat();
    log.mockRestore();
    expect(logged).toContain(token);
  });

  it("KNOWN ISSUE SEC-04: an expired cookie logs the user ID and role", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await visit("/dashboard", await badTokens.expired());
    const error = log.mock.calls.flat().find((value) => value instanceof Error);
    log.mockRestore();
    expect(error).toMatchObject({ payload: user });
  });
});
