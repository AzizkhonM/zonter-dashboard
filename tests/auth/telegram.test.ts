import { readdirSync, readFileSync } from "node:fs";
import type { NextAuthConfig } from "next-auth";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as login } from "@/app/api/auth/login/route";
import { POST as verify } from "@/app/api/auth/verify/route";
import { POST as createOrganization } from "@/app/api/organizations/route";
import { POST as support } from "@/app/api/support/route";
import { signToken, verifyToken } from "@/lib/jwt";
import { prisma } from "@/lib/prisma";
import { sendTelegramMessage } from "@/lib/telegram";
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
} from "../support/helpers";
import { confirmAge } from "../support/google";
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
    await expect(sendTelegramMessage("SUPPORT_REQUEST")).resolves.toBeUndefined();
    expect(fetchDouble).toHaveBeenCalledOnce();
  });

  it.each(failures)("reports %s", async (_failure, cause) => {
    cause();
    await expect(sendTelegramMessage("SUPPORT_REQUEST")).rejects.toThrow();
  });

  it("aborts the request itself after 5 seconds", async () => {
    const controller = new AbortController();
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValue(controller.signal);
    telegramHangs();

    const sending = sendTelegramMessage("SUPPORT_REQUEST");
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
      await sendTelegramMessage("SUPPORT_REQUEST");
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
      expect(destination).toBe("/register/google");
      expect((await confirmAge()).status).toBe(200);
      const user = await prisma.user.findUniqueOrThrow({ where: { email } });
      expect(await verifyToken(cookieJar.get("token")!.value)).toEqual({
        userId: user.id,
        role: "USER",
      });
    },
  ],
];

it.each(flows)("%s never uses Telegram", async (_flow, signIn) => {
  await signIn();
  expect(afterDouble).not.toHaveBeenCalled();
  expect(fetchDouble).not.toHaveBeenCalled();
});

const subject = "Private subject";
const message = "Private message details";
const organization = "Private Club";

function application() {
  const form = new FormData();
  form.set("name", organization);
  form.set("type", "COMMUNITY");
  form.set("locale", "EN");
  form.set("country", "Uzbekistan");
  form.set("description", "Private description");
  form.set("reason", "Private reason");
  return new Request("http://localhost:3000/api/organizations", {
    method: "POST",
    body: form,
  });
}

/** The only two notifications, and the record each must have saved first. */
const notifications = [
  {
    kind: "support request",
    text: "New support request received.",
    send: () => support(post({ subject, message })),
    status: 200,
    saved: () => prisma.supportRequest.count(),
    breakDatabase: () => vi.spyOn(prisma.supportRequest, "create"),
  },
  {
    kind: "organization application",
    text: "New organization application received.",
    send: () => createOrganization(application()),
    status: 201,
    saved: () => prisma.organizationRequest.count(),
    breakDatabase: () => vi.spyOn(prisma.organizationRequest, "create"),
  },
];

describe.each(notifications)("a new $kind", ({ text, send, status, saved, breakDatabase }) => {
  let userId: string;

  beforeEach(async () => {
    userId = (await createUser({ email, name })).id;
    cookieJar.set("token", await signToken({ userId, role: "USER" }));
  });

  const expectNothingPrivate = (value: string) =>
    expectNoneOf(value, {
      token: "test-telegram-token",
      url: "api.telegram.org",
      private: "Private",
      reply,
      email,
      userId,
    });

  it("is announced once, after it is saved, with a fixed text only", async () => {
    let savedWhenScheduled: Promise<number> | undefined;
    const schedule = afterDouble.getMockImplementation()!;
    afterDouble.mockImplementation((task) => {
      savedWhenScheduled = saved();
      schedule(task);
    });

    expect((await send()).status).toBe(status);
    expect(await savedWhenScheduled).toBe(1);
    expect(fetchDouble).not.toHaveBeenCalled();

    await runAfterResponse();
    expect(fetchDouble).toHaveBeenCalledOnce();
    const body = String(fetchDouble.mock.lastCall![1]!.body);
    // The whole payload: nothing else can be in it.
    expect(JSON.parse(body)).toEqual({ chat_id: "test-telegram-chat", text });
    expectNothingPrivate(body);
  });

  it("is neither announced nor reported as received when saving fails", async () => {
    breakDatabase().mockRejectedValue(new Error(`${email} ${subject}`));
    const logs = captureLogs();
    const response = await send();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "SERVER_ERROR" });
    expect(await saved()).toBe(0);
    expect(afterDouble).not.toHaveBeenCalled();
    expectNothingPrivate(logs.text());
  });

  it("does not wait for a Telegram that never answers", async () => {
    telegramHangs();
    expect((await send()).status).toBe(status);
    expect(await saved()).toBe(1);
  });

  it.each(failures)("stays saved after %s, which is logged safely", async (_failure, cause, logged) => {
    cause();
    const logs = captureLogs();
    expect((await send()).status).toBe(status);
    await runAfterResponse();

    expect(await saved()).toBe(1);
    expect(logs.lines).toHaveLength(1);
    expect(logs.text()).toMatch(/^TELEGRAM_NOTIFICATION_FAILED \{/);
    expect(logs.text()).toContain(`"${logged}"`);
    expectNothingPrivate(logs.text());
  });

  it("stays saved when the notification cannot be scheduled", async () => {
    afterDouble.mockImplementation(() => {
      throw new Error(`${reply} ${email}`);
    });
    const logs = captureLogs();
    expect((await send()).status).toBe(status);
    expect(await saved()).toBe(1);
    expect(logs.text()).toMatch(/^TELEGRAM_NOTIFICATION_SCHEDULING_FAILED \{/);
    expectNothingPrivate(logs.text());
  });
});

it("a second pending application is refused without a notification", async () => {
  const user = await createUser({ email, name });
  cookieJar.set("token", await signToken({ userId: user.id, role: "USER" }));
  expect((await createOrganization(application())).status).toBe(201);
  afterDouble.mockClear();
  expect((await createOrganization(application())).status).toBe(409);
  expect(afterDouble).not.toHaveBeenCalled();
});

it("nothing else in the project can use Telegram", () => {
  const files = ["app", "components", "lib", "i18n"]
    .flatMap((folder) =>
      readdirSync(folder, { recursive: true, encoding: "utf8" })
        .filter((file) => /\.(tsx?|mjs|js)$/.test(file))
        .map((file) => `${folder}/${file.replaceAll("\\", "/")}`)
    )
    .concat("auth.ts", "middleware.ts", "instrumentation.ts", "next.config.ts");
  const using = (pattern: RegExp) =>
    files.filter((file) => pattern.test(readFileSync(file, "utf8"))).sort();

  expect(using(/api\.telegram\.org|TELEGRAM_/)).toEqual(["lib/telegram.ts"]);
  expect(using(/lib\/telegram|\.\/telegram|notifyTelegram|sendTelegramMessage/)).toEqual([
    "app/api/organizations/route.ts",
    "app/api/support/route.ts",
    "lib/telegram.ts",
  ]);
});
