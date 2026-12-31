import { Socket } from "node:net";
import { afterAll, beforeEach, inject, vi } from "vitest";
import { assertTestDatabaseUrl, TEST_DATABASE } from "./database-guard";

const testDatabase = inject("testDatabase");
const url = assertTestDatabaseUrl(testDatabase.url);
const POOL_SIZE = 5;

// Prisma reads .env when it loads, but never replaces values that already
// exist. Defining every secret here keeps the real ones out of the tests.
Object.assign(process.env, {
  DATABASE_URL: url,
  JWT_SECRET: "test-only-secret-that-is-not-used-anywhere-else",
  AUTH_SECRET: "test-only-auth-secret",
  NEXTAUTH_SECRET: "test-only-auth-secret",
  AUTH_URL: "http://localhost:3000",
  GOOGLE_CLIENT_ID: "test-google-id",
  GOOGLE_CLIENT_SECRET: "test-google-secret",
  GMAIL_USER: "test@zonter.test",
  GMAIL_APP_PASSWORD: "test-gmail-password",
  TELEGRAM_BOT_TOKEN: "test-telegram-token",
  TELEGRAM_CHAT_ID: "test-telegram-chat",
  R2_ACCOUNT_ID: "test-r2-account",
  R2_ACCESS_KEY_ID: "test-r2-key",
  R2_SECRET_ACCESS_KEY: "test-r2-secret",
  R2_BUCKET_NAME: "test-r2-bucket",
  NEXT_PUBLIC_R2_PUBLIC_URL: "http://localhost/r2",
});

// Real network connections are impossible, apart from the test database.
const originalConnect = Socket.prototype.connect;
Socket.prototype.connect = function (this: Socket, ...args: unknown[]) {
  const first = (Array.isArray(args[0]) ? args[0][0] : args[0]) as
    | { host?: string; port?: number | string; path?: string }
    | undefined;
  const local =
    Boolean(first?.path) ||
    (first?.host === TEST_DATABASE.host &&
      String(first?.port) === TEST_DATABASE.port);
  if (!local) throw new Error("Network access is blocked in tests.");
  return originalConnect.apply(this, args as Parameters<Socket["connect"]>);
} as Socket["connect"];

vi.mock("nodemailer", async () => {
  const { sendMail } = await import("./doubles");
  return { default: { createTransport: () => ({ sendMail }) } };
});

vi.mock("next/headers", async () => {
  const { cookieJar } = await import("./doubles");
  return { cookies: async () => cookieJar };
});

// after() only works inside a running Next.js server.
vi.mock("next/server", async (importOriginal) => {
  const { afterDouble } = await import("./doubles");
  return {
    ...(await importOriginal<typeof import("next/server")>()),
    after: afterDouble,
  };
});

// The URL is passed explicitly, so Prisma cannot fall back to DATABASE_URL.
vi.mock("@/lib/prisma", async () => {
  const { PrismaClient } = await import("@prisma/client");
  const datasourceUrl = `${url}?connection_limit=${POOL_SIZE}&connect_timeout=30&pool_timeout=30`;
  return { prisma: new PrismaClient({ datasourceUrl }) };
});

const { prisma } = await import("@/lib/prisma");
const { resetDoubles } = await import("./doubles");

// Windows sometimes resets a connection when many are opened at once. Opening
// the whole pool here means no test has to open one, so none fails at random.
for (let attempt = 1; ; attempt++) {
  const opened = await Promise.allSettled(
    Array.from({ length: POOL_SIZE }, () => prisma.$queryRaw`SELECT pg_sleep(0.05)::text`)
  );
  const failure = opened.find((result) => result.status === "rejected");
  if (!failure) break;
  if (attempt === 10) throw failure.reason;
}

// Ask the server itself who it is before any test touches data.
const [server] = await prisma.$queryRaw<{ name: string; directory: string }[]>`
  SELECT current_database()::text AS name,
         current_setting('data_directory') AS directory`;
const normalize = (value: string) => value.replaceAll("\\", "/").toLowerCase();
if (
  server.name !== TEST_DATABASE.name ||
  normalize(server.directory) !== normalize(testDatabase.dataDirectory)
) {
  throw new Error("Refusing to run tests: this is not the temporary server.");
}

beforeEach(async () => {
  resetDoubles();
  await prisma.emailVerification.deleteMany();
  // These outlive their user.
  await prisma.supportRequest.deleteMany();
  await prisma.organizationRequest.deleteMany();
  await prisma.policyAcceptance.deleteMany();
  await prisma.user.deleteMany();
});

afterAll(() => prisma.$disconnect());
