import { connect } from "node:net";
import { describe, expect, inject, it } from "vitest";
import { prisma } from "@/lib/prisma";
import { assertTestDatabaseUrl, TEST_DATABASE } from "./database-guard";

const good = "postgresql://zonter_test:secret@127.0.0.1:55432/zonter_test";

describe("test database isolation", () => {
  it("is connected to the temporary server", async () => {
    const [row] = await prisma.$queryRaw<{ port: string; name: string }[]>`
      SELECT current_setting('port') AS port, current_database()::text AS name`;
    expect(row).toEqual({ port: TEST_DATABASE.port, name: TEST_DATABASE.name });
  });

  it("has every project migration, including the partial unique index", async () => {
    const rows = await prisma.$queryRaw<unknown[]>`
      SELECT 1 FROM pg_indexes
      WHERE indexname = 'OrganizationRequest_one_pending_per_user'`;
    expect(rows).toHaveLength(1);
  });

  it("keeps the values from .env out of the test process", () => {
    expect(process.env.DATABASE_URL).toBe(inject("testDatabase").url);
    expect(process.env.TELEGRAM_BOT_TOKEN).toBe("test-telegram-token");
    expect(process.env.GMAIL_APP_PASSWORD).toBe("test-gmail-password");
  });

  it("accepts only the exact test target", () => {
    expect(assertTestDatabaseUrl(good)).toBe(good);
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["invalid", "not a url"],
    ["a Neon host", good.replace("127.0.0.1", "ep-x-pooler.eu-central-1.aws.neon.tech")],
    ["the default PostgreSQL port", good.replace("55432", "5432")],
    ["another database", good.replace(/zonter_test$/, "postgres")],
    ["another user", good.replace("//zonter_test", "//postgres")],
    ["a host override", `${good}?host=example.com`],
  ])("refuses %s", (_name, url) => {
    expect(() => assertTestDatabaseUrl(url)).toThrow("Refusing to run tests");
  });

  it("blocks other network connections", async () => {
    expect(() => connect(5432, "example.com")).toThrow("Network access is blocked");
    await expect(fetch("https://example.com")).rejects.toThrow("Unexpected outgoing");
  });
});
