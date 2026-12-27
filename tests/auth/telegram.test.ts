import type { NextAuthConfig } from "next-auth";
import { afterEach, describe, expect, it, vi } from "vitest";
import { POST as login } from "@/app/api/auth/login/route";
import { POST as verify } from "@/app/api/auth/verify/route";
import { POST as support } from "@/app/api/support/route";
import { signToken, verifyToken } from "@/lib/jwt";
import { prisma } from "@/lib/prisma";
import { notifyTelegram, sendTelegramMessage } from "@/lib/telegram";
import {
  afterDouble,
  cookieJar,
  fetchDouble,
  runAfterResponse,
  telegramHangs,
} from "../support/doubles";
import {
  createCode,
  createUser,
  PASSWORD,
  post,
  sessionCookie,
  startRegistration,
  WRONG_CODE,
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
const { callbacks } = captured.config as NextAuthConfig;
type SignInParams = Parameters<NonNullable<NonNullable<typeof callbacks>["signIn"]>>[0];

const email = "private-person@zonter.test";
const name = "Private Person";
const code = "482913";
const reply = "private Telegram reply";
const url = "https://api.telegram.org/bottest-telegram-token/sendMessage";

const answer = (status: number, body: unknown) => () =>
  fetchDouble.mockImplementation(async () =>
    typeof body === "string"
      ? new Response(body, { status })
      : Response.json(body, { status })
  );

/** What fetch throws; the worst case also has the private URL in its message. */
const refuse = (code: string) => () =>
  fetchDouble.mockRejectedValue(
    new TypeError(`fetch failed ${url}`, {
      cause: Object.assign(new Error(`${code} ${url}`), { code }),
    })
  );

/** Telegram hangs and the time limit passes at once, instead of in 5 seconds. */
function timeOut() {
  telegramHangs();
  vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
    const controller = new AbortController();
    setTimeout(
      () => controller.abort(new DOMException(reply, "TimeoutError")),
      5
    );
    return controller.signal;
  });
}

/** Each failure, how to cause it and the identifier it must log. */
const failures: [string, () => void, string][] = [
  ["HTTP 200 with ok: false", answer(200, { ok: false, description: reply }), "TELEGRAM_NOT_OK"],
  ["HTTP 200 without ok", answer(200, { description: reply }), "TELEGRAM_NOT_OK"],
  ["HTTP 200 with null", answer(200, null), "TELEGRAM_NOT_OK"],
  ["HTTP 200 with invalid JSON", answer(200, `<p>${reply}</p>`), "SyntaxError"],
  ...[400, 401, 403, 429, 500].map((status): [string, () => void, string] => [
    `HTTP ${status}`,
    answer(status, { ok: false, description: reply }),
    `HTTP_${status}`,
  ]),
  ["HTTP 500 with ok: true", answer(500, { ok: true }), "HTTP_500"],
  ["a refused connection", refuse("ECONNREFUSED"), "ECONNREFUSED"],
  ["a DNS failure", refuse("ENOTFOUND"), "ENOTFOUND"],
  ["a timeout", timeOut, "TimeoutError"],
];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("sendTelegramMessage", () => {
  it("succeeds only when Telegram confirms", async () => {
    await expect(sendTelegramMessage("hello")).resolves.toBeUndefined();
    expect(fetchDouble).toHaveBeenCalledOnce();
  });

  it.each(failures)("reports %s", async (_failure, cause) => {
    cause();
    await expect(sendTelegramMessage("hello")).rejects.toThrow();
  });

  it("aborts the request itself after 5 seconds", async () => {
    const controller = new AbortController();
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValue(controller.signal);
    telegramHangs();

    const sending = sendTelegramMessage("hello");
    expect(timeout).toHaveBeenCalledExactlyOnceWith(5000);
    expect(fetchDouble.mock.lastCall![1]!.signal).toBe(controller.signal);

    const reason = new DOMException("late", "TimeoutError");
    controller.abort(reason);
    await expect(sending).rejects.toBe(reason);
  });

  it.each(["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID"])(
    "sends nothing without %s",
    async (setting) => {
      vi.stubEnv(setting, "");
      await sendTelegramMessage("hello");
      expect(fetchDouble).not.toHaveBeenCalled();
    }
  );
});

/** Each flow signs in and checks everything the user should end up with. */
const flows: [string, () => Promise<void>][] = [
  [
    "login",
    async () => {
      const user = await createUser({ email, name });
      const response = await login(post({ email, password: PASSWORD }));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        success: true,
        role: "USER",
        redirectTo: "/dashboard",
      });
      expect(await verifyToken(sessionCookie(response)!.value)).toEqual({
        userId: user.id,
        role: "USER",
      });
    },
  ],
  [
    "verification",
    async () => {
      const user = await createUser({ email, name, isActive: false });
      await startRegistration(user);
      await createCode(email, code);
      const response = await verify(post({ email, code }));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ success: true });
      expect(await verifyToken(sessionCookie(response)!.value)).toEqual({
        userId: user.id,
        role: "USER",
      });
      expect((await prisma.user.findFirstOrThrow()).isActive).toBe(true);
      expect(await prisma.emailVerification.count()).toBe(0);
    },
  ],
  [
    "Google sign-in",
    async () => {
      const destination = await callbacks!.signIn!({
        user: { email, name },
        account: { provider: "google", providerAccountId: "google-1", type: "oidc" },
        profile: { email_verified: true },
      } as SignInParams);
      expect(destination).toBe("/dashboard");
      const user = await prisma.user.findUniqueOrThrow({ where: { email } });
      expect(await verifyToken(cookieJar.get("token")!.value)).toEqual({
        userId: user.id,
        role: "USER",
      });
    },
  ],
];

async function expectNothingPrivate(text: string) {
  const user = await prisma.user.findUniqueOrThrow({ where: { email } });
  expectNoneOf(text, {
    token: "test-telegram-token",
    chat: "test-telegram-chat",
    url: "api.telegram.org",
    message: "Provider",
    reply,
    email,
    name,
    userId: user.id,
  });
}

describe.each(flows)("%s", (_flow, signIn) => {
  it("announces the sign-in once, after the response", async () => {
    await signIn();
    expect(afterDouble).toHaveBeenCalledOnce();
    expect(fetchDouble).not.toHaveBeenCalled();

    await runAfterResponse();
    expect(fetchDouble).toHaveBeenCalledOnce();
    const { text } = JSON.parse(String(fetchDouble.mock.lastCall![1]!.body));
    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    for (const detail of [name, email, user.id]) expect(text).toContain(detail);
  });

  it("does not wait for a Telegram that never answers", async () => {
    telegramHangs();
    await signIn();
    expect(fetchDouble).not.toHaveBeenCalled();

    let finished = false;
    void runAfterResponse().then(() => (finished = true));
    await vi.waitFor(() => expect(fetchDouble).toHaveBeenCalledOnce());
    expect(finished).toBe(false);
  });

  it.each(failures)("survives %s and logs it safely", async (_failure, cause, logged) => {
    cause();
    const logs = captureLogs();
    await signIn();
    expect(logs.lines).toEqual([]);

    await runAfterResponse();
    expect(logs.lines).toHaveLength(1);
    expect(logs.text()).toMatch(/^TELEGRAM_NOTIFICATION_FAILED \{/);
    expect(logs.text()).toContain(`"${logged}"`);
    await expectNothingPrivate(logs.text());
  });

  it("survives a failure to schedule the notification", async () => {
    afterDouble.mockImplementation(() => {
      throw new Error(`${reply} ${email}`);
    });
    const logs = captureLogs();
    await signIn();
    expect(fetchDouble).not.toHaveBeenCalled();
    expect(logs.lines).toHaveLength(1);
    expect(logs.text()).toMatch(/^TELEGRAM_NOTIFICATION_SCHEDULING_FAILED \{/);
    await expectNothingPrivate(logs.text());
  });
});

describe("no notification", () => {
  afterEach(() => expect(afterDouble).not.toHaveBeenCalled());

  it("for a wrong password", async () => {
    await createUser({ email });
    expect((await login(post({ email, password: "wrong" }))).status).toBe(401);
  });

  it("for a wrong code", async () => {
    await startRegistration(await createUser({ email, isActive: false }));
    await createCode(email, code);
    expect((await verify(post({ email, code: WRONG_CODE }))).status).toBe(400);
  });

  it("for an expired code", async () => {
    await startRegistration(await createUser({ email, isActive: false }));
    await createCode(email, code, { expiresAt: new Date(Date.now() - 1000) });
    expect((await verify(post({ email, code }))).status).toBe(400);
  });
});

it("notifyTelegram never throws", () => {
  afterDouble.mockImplementation(() => {
    throw new Error("no request");
  });
  captureLogs();
  expect(() => notifyTelegram("hello")).not.toThrow();
});

describe("support form", () => {
  it.each(failures)("keeps its response after %s", async (_failure, cause, logged) => {
    cause();
    const user = await createUser({ email, name });
    cookieJar.set("token", await signToken({ userId: user.id, role: "USER" }));
    const logs = captureLogs();

    const response = await support(
      post({ subject: "Provider question", message: "Provider details" })
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true });
    expect(logs.lines).toHaveLength(1);
    expect(logs.text()).toMatch(/^TELEGRAM_SUPPORT_NOTIFICATION_FAILED \{/);
    expect(logs.text()).toContain(`"${logged}"`);
    await expectNothingPrivate(logs.text());
  });
});
