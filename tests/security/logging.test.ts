import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { NextAuthConfig } from "next-auth";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { POST as reviewRequest } from "@/app/api/admin/organization-requests/[id]/route";
import { GET as listRequests } from "@/app/api/admin/organization-requests/route";
import {
  GET as getOrganization,
  PATCH as patchOrganization,
} from "@/app/api/admin/organizations/[slug]/route";
import { GET as listOrganizations } from "@/app/api/admin/organizations/route";
import { POST as login } from "@/app/api/auth/login/route";
import { GET as me } from "@/app/api/auth/me/route";
import { POST as otpExpiry } from "@/app/api/auth/otp-expiry/route";
import { GET as authProfile } from "@/app/api/auth/profile/route";
import { POST as register } from "@/app/api/auth/register/route";
import { POST as resend } from "@/app/api/auth/resend-otp/route";
import { POST as verify } from "@/app/api/auth/verify/route";
import { POST as createOrganization } from "@/app/api/organizations/route";
import { PATCH as changePassword } from "@/app/api/profile/password/route";
import { PATCH as updateProfile } from "@/app/api/profile/route";
import { POST as support } from "@/app/api/support/route";
import { signToken } from "@/lib/jwt";
import { prisma } from "@/lib/prisma";
import { describeError, logError, withSafeErrors } from "@/lib/safe-log";
import middleware from "@/middleware";
import {
  cookieJar,
  fetchDouble,
  runAfterResponse,
  sendMail,
} from "../support/doubles";
import {
  createUser,
  keepRegistration,
  lastEmailedCode,
  passTime,
  PASSWORD,
  post,
  sessionCookie,
  signTestToken,
  startRegistration,
} from "../support/helpers";
import { captureLogs, expectNoneOf } from "../support/logs";

const captured = vi.hoisted(() => ({ config: undefined as unknown }));
vi.mock("next-auth", () => ({
  default: (config: unknown) => {
    captured.config = config;
    return {};
  },
}));
vi.mock("next-auth/providers/google", () => ({ default: () => ({}) }));
await import("@/auth");
const authConfig = captured.config as NextAuthConfig;

const email = "private-person@zonter.test";
const secrets = {
  password: "Secret-Password-1",
  hash: "$2b$10$abcdefghijklmnopqrstuv",
  code: "482913",
  token: "eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOiJ1MSJ9.c2lnbmF0dXJl",
  email,
  bearer: "Bearer abc.def",
  telegram: "bot123456:telegram-token",
  userId: "user-id-123",
  role: "SUPER_ADMIN",
};

/** The worst case: every field of the error carries something private. */
function hostileError() {
  const text = Object.values(secrets).join("\n");
  return Object.assign(new Error(text, { cause: { err: new Error(text) } }), {
    code: secrets.code,
    payload: { userId: secrets.userId, role: secrets.role },
    response: text,
    recipient: email,
    headers: { cookie: `token=${secrets.token}`, authorization: secrets.bearer },
  });
}

afterEach(() => vi.restoreAllMocks());

describe("middleware", () => {
  const session = { userId: "user-id-123", role: "SUPER_ADMIN" } as const;

  it.each([
    [
      "expired",
      "ERR_JWT_EXPIRED",
      () => signTestToken(session, { expiresAt: Date.now() - 60_000 }),
    ],
    [
      "wrongly signed",
      "ERR_JWS_SIGNATURE_VERIFICATION_FAILED",
      () => signTestToken(session, { secret: "another-secret" }),
    ],
    ["malformed", "ERR_JWS_INVALID", async () => "malformed-token-value"],
  ])("logs only the reason for an %s token", async (_kind, code, makeToken) => {
    const token = await makeToken();
    const logs = captureLogs();
    await middleware(
      new NextRequest("http://localhost:3000/dashboard", {
        headers: { cookie: `token=${token}`, authorization: secrets.bearer },
      })
    );
    expect(logs.lines).toHaveLength(1);
    expect(logs.text()).toContain("TOKEN_VERIFICATION_FAILED");
    expect(logs.text()).toContain(code);
    expectNoneOf(logs.text(), {
      ...session,
      token,
      payload: token.split(".")[1] ?? token,
      bearer: secrets.bearer,
    });
  });

  it("logs nothing for a valid token", async () => {
    const token = await signToken(session);
    const logs = captureLogs();
    await middleware(
      new NextRequest("http://localhost:3000/admin", {
        headers: { cookie: `token=${token}` },
      })
    );
    expect(logs.lines).toEqual([]);
  });
});

describe("/api/auth/me", () => {
  it("logs nothing for a signed-in user", async () => {
    const user = await createUser({ email });
    cookieJar.set("token", await signToken({ userId: user.id, role: "USER" }));
    const logs = captureLogs();
    expect((await me()).status).toBe(200);
    expect(logs.lines).toEqual([]);
  });

  it("logs nothing for an expired token", async () => {
    cookieJar.set(
      "token",
      await signTestToken(
        { userId: "user-id-123", role: "USER" },
        { expiresAt: Date.now() - 60_000 }
      )
    );
    const logs = captureLogs();
    expect((await me()).status).toBe(401);
    expect(logs.lines).toEqual([]);
  });
});

it("logs no secrets while registering, verifying and logging in", async () => {
  const logs = captureLogs();
  const registered = keepRegistration(
    await register(post({ email, password: PASSWORD, name: "Private Name", locale: "en" }))
  );
  const code = lastEmailedCode();
  await verify(post({ email, code: "000000" }));
  const verified = await verify(post({ email, code }));
  await login(post({ email, password: "Wrong-Password-1" }));
  const loggedIn = await login(post({ email, password: PASSWORD }));
  const user = await prisma.user.findUniqueOrThrow({ where: { email } });

  expectNoneOf(logs.text(), {
    email,
    code,
    password: PASSWORD,
    wrongPassword: "Wrong-Password-1",
    name: "Private Name",
    hash: user.password!,
    verifyToken: sessionCookie(verified)!.value,
    loginToken: sessionCookie(loggedIn)!.value,
    registrationCookie: registered.headers.get("set-cookie")!.split(/[=;]/)[1],
  });
});

describe("failures", () => {
  it.each([
    ["login", login, "LOGIN_ERROR"],
    ["verify", verify, "VERIFY_ERROR"],
    ["register", register, "REGISTER_ERROR"],
    ["resend-otp", resend, "RESEND_OTP_ERROR"],
    ["otp-expiry", otpExpiry, "OTP_EXPIRY_ERROR"],
  ])("%s logs no part of a request body", async (_name, route, event) => {
    // JSON.parse quotes the start of the body in its error message.
    const logs = captureLogs();
    const response = await logs.run(() => route(post("hunter2")));
    expect(response?.status).toBe(400);
    expect(logs.lines).toEqual([]);

    // Unexpected errors are still logged, but without private details.
    const broken = new Request(post({}), {
      body: new ReadableStream({
        pull() {
          throw hostileError();
        },
      }),
      duplex: "half",
    } as RequestInit);
    await logs.run(() => route(broken));
    expect(logs.lines).toHaveLength(1);
    expect(logs.text()).toContain(event);
    expectNoneOf(logs.text(), secrets);
  });

  const request = () => post({});
  const byId = { params: Promise.resolve({ id: "1" }) };
  const bySlug = { params: Promise.resolve({ slug: "one" }) };
  it.each<[string, () => Promise<Response>]>([
    ["AUTH_ME_ERROR", () => me()],
    ["AUTH_PROFILE_ERROR", () => authProfile()],
    ["PROFILE_UPDATE_ERROR", () => updateProfile(request())],
    ["PASSWORD_UPDATE_ERROR", () => changePassword(request())],
    ["SUPPORT_REQUEST_ERROR", () => support(request())],
    ["CREATE_ORGANIZATION_ERROR", () => createOrganization(request())],
    ["GET_ADMIN_ORGANIZATIONS_ERROR", () => listOrganizations()],
    ["GET_ADMIN_ORGANIZATION_ERROR", () => getOrganization(request(), bySlug)],
    ["PATCH_ADMIN_ORGANIZATION_ERROR", () => patchOrganization(request(), bySlug)],
    ["GET_ORGANIZATION_REQUESTS_ERROR", () => listRequests()],
    ["REVIEW_ORGANIZATION_REQUEST_ERROR", () => reviewRequest(request(), byId)],
  ])("%s hides everything private in the error", async (event, route) => {
    vi.spyOn(cookieJar, "get").mockImplementation(() => {
      throw hostileError();
    });
    const logs = captureLogs();
    expect((await route()).status).toBe(500);
    expect(logs.lines).toHaveLength(1);
    expect(logs.text()).toContain(event);
    expectNoneOf(logs.text(), secrets);
  });

  it("does not log mail server details", async () => {
    sendMail.mockRejectedValue(hostileError());
    const logs = captureLogs();
    await logs.run(() => register(post({ email, password: PASSWORD, name: "Anna" })));
    await startRegistration(await prisma.user.findUniqueOrThrow({ where: { email } }));
    await passTime();
    await logs.run(() => resend(post({ email })));
    expect(logs.text()).toContain("REGISTER_ERROR");
    expect(logs.text()).toContain("RESEND_OTP_ERROR");
    expectNoneOf(logs.text(), secrets);
  });

  it("does not log the Telegram token or message", async () => {
    const user = await createUser({ email });
    cookieJar.set("token", await signToken({ userId: user.id, role: "USER" }));
    fetchDouble.mockRejectedValue(hostileError());
    const logs = captureLogs();
    await logs.run(() => login(post({ email, password: PASSWORD })));
    await logs.run(runAfterResponse);
    await logs.run(() => support(post({ subject: "Subject", message: "Private text" })));
    expect(logs.text()).toContain("TELEGRAM_NOTIFICATION_FAILED");
    expect(logs.text()).toContain("TELEGRAM_SUPPORT_NOTIFICATION_FAILED");
    expectNoneOf(logs.text(), { ...secrets, message: "Private text" });
  });

  it("Auth.js errors are logged without details", () => {
    const logs = captureLogs();
    authConfig.logger!.error!(hostileError());
    expect(logs.text()).toContain("AUTHJS_ERROR");
    expectNoneOf(logs.text(), secrets);
  });
});

describe("safe-log", () => {
  it("keeps what is needed for debugging", () => {
    const error = Object.assign(new TypeError("private"), { code: "ECONNRESET" });
    const described = describeError(new Error("REQUEST_NOT_FOUND", { cause: error }));
    expect(described).toMatchObject({
      name: "Error",
      code: "REQUEST_NOT_FOUND",
      at: expect.stringMatching(/logging\.test\.ts:\d+:\d+/),
      cause: { name: "TypeError", code: "ECONNRESET" },
    });
  });

  it("names Auth.js errors by type, because builds shorten class names", () => {
    const error = Object.assign(new Error("private"), {
      name: "O",
      type: "CallbackRouteError",
    });
    expect(describeError(error).name).toBe("CallbackRouteError");
  });

  it.each([
    ["a string", "Secret-Password-1"],
    ["an unsafe type", Object.assign(new Error("x"), { type: "Secret-Password-1" })],
    ["an object", { password: "Secret-Password-1" }],
    ["an unsafe name", Object.assign(new Error("x"), { name: "Secret-Password-1" })],
    ["a message changed later", Object.assign(new Error("Secret-Password-1"), { message: "x!" })],
    ["a fake stack line", new Error("a\n    at Secret-Password-1:1:1")],
  ])("hides %s", (_name, value) => {
    const logs = captureLogs();
    logError("TEST", value);
    expect(logs.lines).toHaveLength(1);
    expectNoneOf(logs.text(), { secret: "Secret-Password-1" });
  });

  it("does not change successful responses", async () => {
    const response = new Response();
    expect(await withSafeErrors("TEST", async () => response)()).toBe(response);
  });
});

describe("source code", () => {
  const root = process.cwd();
  const files = ["app", "components", "lib"]
    .flatMap((folder) =>
      readdirSync(join(root, folder), { recursive: true, encoding: "utf8" })
        .filter((file) => /\.tsx?$/.test(file))
        .map((file) => join(folder, file).replaceAll("\\", "/"))
    )
    .concat("auth.ts", "middleware.ts")
    .map((file) => ({ file, code: readFileSync(join(root, file), "utf8") }));

  it("server code logs only through lib/safe-log.ts", () => {
    const direct = files
      .filter(({ code }) => !/^\s*["']use client["']/.test(code))
      .filter(({ code }) => /\bconsole\./.test(code))
      .map(({ file }) => file);
    expect(direct).toEqual(["lib/safe-log.ts"]);
  });

  it("browser code does not log API responses or users", () => {
    const unsafe = files
      .filter(({ code }) =>
        // Ignore the words inside plain message strings.
        /console\.\w+\([^)]*\b(data|user|email|password|otp|code|token)\b/.test(
          code.replace(/"[^"\n]*"/g, '""')
        )
      )
      .map(({ file }) => file);
    expect(unsafe).toEqual([]);
  });
});
