import dns from "node:dns";
import { Socket } from "node:net";
import type * as S3 from "@aws-sdk/client-s3";
import type Nodemailer from "nodemailer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import {
  afterDouble,
  cookieJar,
  fetchDouble,
  runAfterResponse,
} from "../support/doubles";
import {
  createCode,
  createUser,
  PASSWORD,
  post,
  sessionCookie,
  signTestToken,
  startRegistration,
} from "../support/helpers";
import { captureLogs, expectNoneOf } from "../support/logs";

const LOCAL_DATABASE =
  "postgresql://zonter_manual@127.0.0.1:55433/zonter_manual";
const email = "private-person@zonter.test";
const name = "Private Person";

/** Every attempt to look up a name or open a connection, made or not. */
const attempts: string[] = [];
const createTransport = vi.fn();
const createS3Client = vi.fn();

type Callback = (error: Error) => void;

/** Records the attempt and fails it, so nothing can leave the computer. */
function recordNetwork() {
  attempts.length = 0;

  vi.spyOn(Socket.prototype, "connect").mockImplementation(((
    ...args: unknown[]
  ) => {
    attempts.push(`connect ${JSON.stringify(args[0])}`);
    throw new Error("Network access is blocked in tests.");
  }) as never);

  const refuse = (...args: unknown[]) => {
    attempts.push(`lookup ${args[0]}`);
    process.nextTick(args.at(-1) as Callback, new Error("No lookups in tests."));
  };
  const refusePromise = async (host: unknown) => {
    attempts.push(`lookup ${host}`);
    throw new Error("No lookups in tests.");
  };
  for (const target of [dns, dns.Resolver.prototype]) {
    vi.spyOn(target, "resolve4").mockImplementation(refuse as never);
    vi.spyOn(target, "resolve6").mockImplementation(refuse as never);
  }
  vi.spyOn(dns, "lookup").mockImplementation(refuse as never);
  vi.spyOn(dns.promises, "lookup").mockImplementation(refusePromise as never);
}

/** Loads the app code again, with the real mail and storage libraries. */
function useFlag(flag: string | undefined, databaseUrl?: string) {
  vi.resetModules();
  vi.stubEnv("MANUAL_TEST_MODE", flag);
  // Only the flag check reads this. The prisma below stays on the test server.
  vi.stubEnv("DATABASE_URL", databaseUrl);
}

beforeEach(() => {
  createTransport.mockClear();
  createS3Client.mockClear();
  recordNetwork();

  // Shared with this file, so reloading the app does not create new ones.
  vi.doMock("@/lib/prisma", () => ({ prisma }));
  vi.doMock("next/headers", () => ({ cookies: async () => cookieJar }));
  vi.doMock("next/server", async (importOriginal) => ({
    ...(await importOriginal<typeof import("next/server")>()),
    after: afterDouble,
  }));

  vi.doMock("nodemailer", async () => {
    const { default: real } = await vi.importActual<{
      default: typeof Nodemailer;
    }>("nodemailer");
    createTransport.mockImplementation(real.createTransport);
    return { default: { createTransport } };
  });
  vi.doMock("@aws-sdk/client-s3", async () => {
    const real = await vi.importActual<typeof S3>("@aws-sdk/client-s3");
    return {
      ...real,
      S3Client: class extends real.S3Client {
        constructor(config: S3.S3ClientConfig) {
          createS3Client(config);
          super(config);
        }
      },
    };
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("with MANUAL_TEST_MODE=1", () => {
  beforeEach(() => useFlag("1", LOCAL_DATABASE));

  afterEach(() => {
    expect(createTransport).not.toHaveBeenCalled();
    expect(createS3Client).not.toHaveBeenCalled();
    expect(fetchDouble).not.toHaveBeenCalled();
    expect(attempts).toEqual([]);
  });

  it("refuses both kinds of email without personal data in the error", async () => {
    const { sendVerificationEmail } = await import("@/lib/email");
    const { sendOrganizationEmail } = await import("@/lib/organization-email");
    const refused = new Error("MANUAL_TEST_EMAIL_DISABLED");

    await expect(sendVerificationEmail(email, "482913", "en")).rejects.toEqual(
      refused
    );
    await expect(
      sendOrganizationEmail({
        email,
        organizationName: name,
        locale: "en",
        type: "APPROVED",
      })
    ).rejects.toEqual(refused);
  });

  it("finishes Telegram messages without a request", async () => {
    const { sendTelegramMessage } = await import("@/lib/telegram");
    await expect(sendTelegramMessage(email)).resolves.toBeUndefined();
  });

  it("refuses R2 uploads and deletes", async () => {
    const { r2 } = await import("@/lib/r2");
    const { DeleteObjectCommand, PutObjectCommand } = await import(
      "@aws-sdk/client-s3"
    );
    const file = { Bucket: "bucket", Key: "organization-logo/logo.png" };
    const refused = new Error("MANUAL_TEST_STORAGE_DISABLED");

    await expect(
      r2.send(new PutObjectCommand({ ...file, Body: "x" }))
    ).rejects.toEqual(refused);
    await expect(r2.send(new DeleteObjectCommand(file))).rejects.toEqual(
      refused
    );
  });

  it("stops registration at the email step, after saving the user", async () => {
    const logs = captureLogs();
    const { POST: register } = await import("@/app/api/auth/register/route");

    const response = await register(
      post({ email, name, password: PASSWORD, locale: "en" })
    );

    expect(response.status).toBe(500);
    expect(logs.lines).toHaveLength(1);
    // The same pattern B2 looks for.
    expect(logs.text()).toMatch(
      /^REGISTER_ERROR \{"name":"Error","code":"MANUAL_TEST_EMAIL_DISABLED"/
    );
    expectNoneOf(logs.text(), { email, name, password: PASSWORD });
    expect(await prisma.user.findUnique({ where: { email } })).toMatchObject({
      name,
      isActive: false,
    });
    expect(await prisma.emailVerification.count({ where: { email } })).toBe(1);
  });

  it("stops resending a code at the email step", async () => {
    const logs = captureLogs();
    const { POST: resend } = await import("@/app/api/auth/resend-otp/route");
    await startRegistration(await createUser({ email, isActive: false }));

    expect((await resend(post({ email }))).status).toBe(500);
    expect(logs.text()).toContain("MANUAL_TEST_EMAIL_DISABLED");
    expectNoneOf(logs.text(), { email });
  });

  it("completes verification, login and the account lookup", async () => {
    const { POST: verify } = await import("@/app/api/auth/verify/route");
    const { POST: login } = await import("@/app/api/auth/login/route");
    const { GET: me } = await import("@/app/api/auth/me/route");
    await startRegistration(await createUser({ email, name, isActive: false }));
    await createCode(email, "482913");

    const verified = await verify(post({ email, code: "482913" }));
    expect(verified.status).toBe(200);
    expect(sessionCookie(verified)?.value).toBeTruthy();

    const refused = await login(post({ email, password: "wrong" }));
    expect(refused.status).toBe(401);

    const loggedIn = await login(post({ email, password: PASSWORD }));
    expect(loggedIn.status).toBe(200);

    cookieJar.set("token", sessionCookie(loggedIn)!.value);
    expect((await (await me()).json()).user).toMatchObject({ email, name });

    // One notification each; the check after every test proves none is sent.
    expect(afterDouble).toHaveBeenCalledTimes(2);
    await runAfterResponse();
  });

  it("refuses an organization logo and saves no request", async () => {
    const logs = captureLogs();
    const { POST: createOrganization } = await import(
      "@/app/api/organizations/route"
    );
    const user = await createUser({ email, name });
    cookieJar.set(
      "token",
      await signTestToken({ userId: user.id, role: "USER" })
    );
    const form = new FormData();
    form.set("name", "Test Club");
    form.set("type", "COMMUNITY");
    form.set("locale", "EN");
    form.set("country", "Uzbekistan");
    form.set("logo", new File(["x"], "logo.png", { type: "image/png" }));

    const response = await createOrganization(
      new Request("http://localhost:3000/api/organizations", {
        method: "POST",
        body: form,
      })
    );

    expect(response.status).toBe(500);
    expect(logs.text()).toContain("MANUAL_TEST_STORAGE_DISABLED");
    expect(await prisma.organizationRequest.count()).toBe(0);
  });

  it("reports the running process at startup", async () => {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    const logs = captureLogs();
    const { register } = await import("@/instrumentation");

    await register();
    expect(logs.lines).toEqual([`MANUAL_TEST_MODE_ACTIVE pid ${process.pid}.`]);
  });
});

describe("without the flag", () => {
  beforeEach(() => useFlag(undefined, "postgresql://user@db.example/app"));

  it("creates the same Gmail client and tries to send", async () => {
    const { sendVerificationEmail } = await import("@/lib/email");

    expect(createTransport).toHaveBeenCalledExactlyOnceWith({
      service: "gmail",
      auth: { user: "test@zonter.test", pass: "test-gmail-password" },
    });
    // Also proves that the recorder sees a real attempt.
    await expect(sendVerificationEmail(email, "482913", "en")).rejects.toThrow();
    expect(attempts.join()).toContain("smtp.gmail.com");
  });

  it("passes the same organization email to Gmail", async () => {
    const { sendOrganizationEmail } = await import("@/lib/organization-email");
    const transporter = createTransport.mock.results[0].value;
    const send = vi.spyOn(transporter, "sendMail").mockResolvedValue({});

    await sendOrganizationEmail({
      email,
      organizationName: name,
      locale: "en",
      type: "APPROVED",
    });
    expect(send).toHaveBeenCalledExactlyOnceWith({
      from: '"Zonter" <test@zonter.test>',
      to: email,
      subject: expect.any(String),
      html: expect.stringContaining(name),
    });
  });

  it("sends the same Telegram request, with a time limit", async () => {
    const { sendTelegramMessage } = await import("@/lib/telegram");
    await sendTelegramMessage("hello");

    expect(fetchDouble).toHaveBeenCalledExactlyOnceWith(
      "https://api.telegram.org/bottest-telegram-token/sendMessage",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: "test-telegram-chat",
          text: "hello",
          parse_mode: "HTML",
        }),
        signal: expect.any(AbortSignal),
      }
    );
  });

  it("creates the same R2 client and tries to upload", async () => {
    const { r2 } = await import("@/lib/r2");
    const { PutObjectCommand } = await import("@aws-sdk/client-s3");

    expect(createS3Client).toHaveBeenCalledExactlyOnceWith({
      region: "auto",
      endpoint: "https://test-r2-account.r2.cloudflarestorage.com",
      credentials: {
        accessKeyId: "test-r2-key",
        secretAccessKey: "test-r2-secret",
      },
    });
    await expect(
      r2.send(new PutObjectCommand({ Bucket: "b", Key: "k", Body: "x" }))
    ).rejects.toThrow();
    expect(attempts.join()).toContain("r2.cloudflarestorage.com");
  });

  it("does nothing at startup", async () => {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    const logs = captureLogs();
    const { register } = await import("@/instrumentation");

    await register();
    expect(logs.lines).toEqual([]);
  });
});

describe("fails closed", () => {
  it.each([
    ["an empty flag", "", LOCAL_DATABASE],
    ["0", "0", LOCAL_DATABASE],
    ["true", "true", LOCAL_DATABASE],
    ["a flag with a space", "1 ", LOCAL_DATABASE],
    ["no database", "1", undefined],
    ["an empty database", "1", ""],
    ["Neon", "1", "postgresql://u:p@ep-x.eu-central-1.aws.neon.tech/neondb"],
    ["another host", "1", LOCAL_DATABASE.replace("127.0.0.1", "10.0.0.1")],
    ["another port", "1", LOCAL_DATABASE.replace("55433", "5432")],
    ["another database", "1", LOCAL_DATABASE.replace(/zonter_manual$/, "app")],
    ["another user", "1", LOCAL_DATABASE.replace("zonter_manual@", "postgres@")],
    ["a host override", "1", `${LOCAL_DATABASE}?host=db.example.com`],
  ])("refuses %s", async (_name, flag, databaseUrl) => {
    useFlag(flag, databaseUrl);
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    const refused = "MANUAL_TEST_MODE_REFUSED";

    for (const load of [
      () => import("@/lib/email"),
      () => import("@/lib/organization-email"),
      () => import("@/lib/telegram"),
      () => import("@/lib/r2"),
      async () => (await import("@/instrumentation")).register(),
    ]) {
      await expect(load()).rejects.toThrow(refused);
    }
    expect(createTransport).not.toHaveBeenCalled();
    expect(createS3Client).not.toHaveBeenCalled();
    expect(attempts).toEqual([]);
  });
});
