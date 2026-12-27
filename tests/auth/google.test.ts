import type { NextAuthConfig } from "next-auth";
import { afterEach, describe, expect, it, vi } from "vitest";
import { POST as login } from "@/app/api/auth/login/route";
import { POST as register } from "@/app/api/auth/register/route";
import { verifyToken } from "@/lib/jwt";
import { prisma } from "@/lib/prisma";
import {
  cookieJar,
  fetchDouble,
  runAfterResponse,
  telegramIsDown,
} from "../support/doubles";
import {
  createUser,
  PASSWORD,
  post,
  sessionCookie,
} from "../support/helpers";

// Only our own callbacks are tested. Auth.js's exchange with Google is not.
const captured = vi.hoisted(() => ({ config: undefined as unknown }));
vi.mock("next-auth", () => ({
  default: (config: unknown) => {
    captured.config = config;
    return {};
  },
}));
vi.mock("next-auth/providers/google", () => ({ default: () => ({}) }));
await import("@/auth");

const { callbacks } = captured.config as NextAuthConfig;
type SignInParams = Parameters<NonNullable<NonNullable<typeof callbacks>["signIn"]>>[0];

const email = "player@zonter.test";

function googleSignIn(profile: SignInParams["profile"] = { email_verified: true }) {
  return callbacks!.signIn!({
    user: { email, name: "Google Name" },
    account: { provider: "google", providerAccountId: "google-1", type: "oidc" },
    profile,
  } as SignInParams);
}

async function sessionUser() {
  return verifyToken(cookieJar.get("token")!.value);
}

afterEach(() => vi.unstubAllEnvs());

describe("Google sign-in", () => {
  it("creates an active account for a new email", async () => {
    expect(await googleSignIn()).toBe("/dashboard");
    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    expect(user).toMatchObject({
      name: "Google Name",
      role: "USER",
      isActive: true,
      authProvider: "GOOGLE",
      password: "",
    });
    expect(await sessionUser()).toEqual({ userId: user.id, role: "USER" });
    expect(cookieJar.values.get("token")!.options).toEqual({
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      path: "/",
    });
  });

  it("reuses the account on the next sign-in", async () => {
    await googleSignIn();
    await googleSignIn();
    expect(await prisma.user.count()).toBe(1);
  });

  it("signs in to an existing verified local account without changing it", async () => {
    const before = await createUser();
    await googleSignIn();
    expect(await prisma.user.findUnique({ where: { email } })).toEqual(before);
    expect(await sessionUser()).toEqual({ userId: before.id, role: "USER" });
    expect((await login(post({ email, password: PASSWORD }))).status).toBe(200);
  });

  it("sends an administrator to the admin area", async () => {
    await createUser({ role: "SUPER_ADMIN" });
    expect(await googleSignIn()).toBe("/admin");
  });

  it("still works when Telegram is down", async () => {
    telegramIsDown();
    expect(await googleSignIn()).toBe("/dashboard");
    expect(cookieJar.get("token")).toBeDefined();
    await runAfterResponse();
    expect(fetchDouble).toHaveBeenCalledOnce();
  });

  it("does not allow password login to an account created by Google", async () => {
    await googleSignIn();
    for (const password of ["", PASSWORD]) {
      expect((await login(post({ email, password }))).status).toBe(401);
    }
  });

  it("KNOWN ISSUE SEC-01: an attacker's earlier password survives Google sign-in", async () => {
    await register(
      post({ email, password: "attacker-password", name: "Attacker", locale: "en" })
    );
    await googleSignIn();

    const attacker = await login(post({ email, password: "attacker-password" }));
    expect(attacker.status).toBe(200);
    expect(await verifyToken(sessionCookie(attacker)!.value)).toEqual(
      await sessionUser()
    );
  });

  it("KNOWN ISSUE SEC-01: an email Google has not verified is accepted", async () => {
    await createUser({ role: "SUPER_ADMIN" });
    expect(await googleSignIn({ email_verified: false })).toBe("/admin");
  });

  it.each([
    ["production", true],
    [undefined, true],
    ["development", false],
  ])("with NODE_ENV %s the cookie has Secure: %s", async (environment, secure) => {
    vi.stubEnv("NODE_ENV", environment);
    await googleSignIn();
    expect(cookieJar.values.get("token")!.options!.secure).toBe(secure);
  });
});

describe("redirects after sign-in", () => {
  const baseUrl = "https://zonter.test";
  const redirect = async (url: string) => callbacks!.redirect!({ url, baseUrl });

  it("allows local addresses and replaces foreign ones", async () => {
    expect(await redirect("/admin")).toBe(`${baseUrl}/admin`);
    expect(await redirect(`${baseUrl}/en`)).toBe(`${baseUrl}/en`);
    expect(await redirect("https://evil.test")).toBe(`${baseUrl}/dashboard`);
  });

  it("KNOWN ISSUE (new): accepts a foreign host that starts with our address", async () => {
    const url = "https://zonter.test.evil.test";
    expect(await redirect(url)).toBe(url);
  });
});
