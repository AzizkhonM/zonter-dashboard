import { existsSync, readFileSync } from "node:fs";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/cron/support-requests/route";
import { signToken } from "@/lib/jwt";
import { prisma } from "@/lib/prisma";
import { config } from "@/middleware";
import { afterDouble, cookieJar, fetchDouble, sendMail } from "../support/doubles";
import { createUser } from "../support/helpers";
import { captureLogs, expectNoneOf } from "../support/logs";

// A running Next.js sets this global, and its matcher test helper needs it.
await vi.hoisted(async () => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  Object.assign(globalThis, { AsyncLocalStorage });
});

const secret = "test-only-cron-secret";
const now = "2026-12-30T03:00:00.000Z";

const run = (authorization: string | null = `Bearer ${secret}`) =>
  GET(
    new Request("http://localhost:3000/api/cron/support-requests", {
      headers: authorization === null ? {} : { authorization },
    })
  );

const save = (subject: string, closedAt: string | null, status: "OPEN" | "CLOSED" = "CLOSED") =>
  prisma.supportRequest.create({
    data: {
      subject,
      message: "Private message",
      status,
      closedAt,
      createdAt: "2020-01-01T00:00:00.000Z", // Old on purpose: only closedAt counts.
    },
  });

const left = async () =>
  (await prisma.supportRequest.findMany({ orderBy: { subject: "asc" } })).map(
    ({ subject }) => subject
  );

beforeEach(() => {
  vi.stubEnv("CRON_SECRET", secret);
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(now) });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("the cleanup", () => {
  it("deletes only requests closed at least 12 months ago", async () => {
    await save("long ago", "2020-01-02T00:00:00.000Z");
    await save("just expired", "2025-12-30T03:00:00.000Z");
    await save("keep: one millisecond left", "2025-12-30T03:00:00.001Z");
    await save("keep: closed today", now);
    await save("keep: open", null, "OPEN");
    // These two should not exist, but must be safe if they ever do.
    await save("keep: open with an old date", "2020-01-02T00:00:00.000Z", "OPEN");
    await save("keep: closed without a date", null);

    const response = await run();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, deleted: 2 });
    expect(await left()).toEqual([
      "keep: closed today",
      "keep: closed without a date",
      "keep: one millisecond left",
      "keep: open",
      "keep: open with an old date",
    ]);
  });

  it("can run again, also at the same time, and catches up after missed days", async () => {
    await save("expired", "2025-01-01T00:00:00.000Z");
    await save("expires tomorrow", "2025-12-31T02:00:00.000Z");

    const results = await Promise.all([run(), run(), run()]);
    const deleted = await Promise.all(results.map(async (r) => (await r.json()).deleted));
    expect(deleted.sort()).toEqual([0, 0, 1]);
    expect(await left()).toEqual(["expires tomorrow"]);

    vi.setSystemTime(new Date("2027-01-15T03:00:00.000Z"));
    expect(await (await run()).json()).toEqual({ success: true, deleted: 1 });
    expect(await (await run()).json()).toEqual({ success: true, deleted: 0 });
  });

  it.each([
    // [today, closed, deleted?]
    ["2028-02-29T03:00:00Z", "2027-02-28T03:00:00Z", true],
    ["2028-02-29T03:00:00Z", "2027-03-01T02:00:00Z", false],
    ["2029-02-28T03:00:00Z", "2028-02-29T02:00:00Z", false],
    ["2029-03-01T03:00:00Z", "2028-02-29T02:00:00Z", true],
  ])("is never early around a leap day: on %s, closed %s → %s", async (today, closed, gone) => {
    vi.setSystemTime(new Date(today));
    await save("request", closed);
    await run();
    expect(await left()).toEqual(gone ? [] : ["request"]);
  });

  it.each([
    [
      "28 February, after the hour of the daily run",
      "2027-02-28T10:00:00.000Z",
      ["2028-02-28T03:00:00.000Z", "2028-02-29T03:00:00.000Z"],
      "2028-03-01T03:00:00.000Z",
    ],
    [
      "the last millisecond of 29 February",
      "2028-02-29T23:59:59.999Z",
      // The second is one millisecond before the 12 months are over.
      ["2029-02-28T03:00:00.000Z", "2029-02-28T23:59:59.998Z"],
      "2029-03-01T03:00:00.000Z",
    ],
  ])("keeps a request closed on %s until 1 March", async (_when, closed, kept, deleted) => {
    await save("request", closed);
    for (const today of kept) {
      vi.setSystemTime(new Date(today));
      expect(await (await run()).json(), today).toEqual({ success: true, deleted: 0 });
      expect(await left(), today).toEqual(["request"]);
    }
    vi.setSystemTime(new Date(deleted));
    expect(await (await run()).json()).toEqual({ success: true, deleted: 1 });
    expect(await left()).toEqual([]);
  });

  it("touches nothing else and sends nothing", async () => {
    const user = await createUser();
    await prisma.supportRequest.create({
      data: {
        userId: user.id,
        subject: "expired",
        message: "Private message",
        status: "CLOSED",
        closedAt: "2025-01-01T00:00:00.000Z",
      },
    });
    await prisma.organizationRequest.create({
      data: { userId: user.id, name: "Club", type: "COMMUNITY", status: "REJECTED" },
    });
    await run();
    expect(await left()).toEqual([]);
    expect(await prisma.user.count()).toBe(1);
    expect(await prisma.organizationRequest.count()).toBe(1);
    for (const double of [fetchDouble, sendMail, afterDouble]) {
      expect(double).not.toHaveBeenCalled();
    }
  });

  it("logs nothing on success and nothing private on failure, and can be retried", async () => {
    await save("Private subject", "2025-01-01T00:00:00.000Z");
    const logs = captureLogs();
    const broken = vi
      .spyOn(prisma.supportRequest, "deleteMany")
      .mockRejectedValue(new Error(`Private subject ${secret}`));
    const response = await run();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "SERVER_ERROR" });
    expect(logs.lines).toHaveLength(1);
    expect(logs.text()).toMatch(/^SUPPORT_REQUEST_CLEANUP_ERROR \{/);
    expectNoneOf(logs.text(), { private: "Private", secret });

    broken.mockRestore();
    expect((await run()).status).toBe(200);
    expect(await left()).toEqual([]);
    expect(logs.lines).toHaveLength(1);
  });
});

describe("access", () => {
  const refused = async (authorization: string | null) => {
    await save("expired", "2025-01-01T00:00:00.000Z");
    const response = await run(authorization);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "UNAUTHORIZED" });
    expect(await left()).toEqual(["expired"]);
  };

  it.each([
    ["nothing", null],
    ["an empty header", ""],
    ["no secret", "Bearer "],
    ["a wrong secret", "Bearer another-cron-secret!"],
    ["the secret alone", secret],
    ["the start of the secret", `Bearer ${secret.slice(0, -1)}`],
    ["a longer secret", `Bearer ${secret}x`],
    ["another scheme", `Basic ${secret}`],
  ])("refuses %s", async (_name, authorization) => refused(authorization));

  it.each([
    [undefined, "Bearer undefined"],
    [undefined, null],
    ["", "Bearer "],
    ["", "Bearer"],
  ])("refuses everybody while CRON_SECRET is %j: %j", async (value, authorization) => {
    vi.stubEnv("CRON_SECRET", value);
    await refused(authorization);
  });

  it("refuses a signed-in administrator without the secret", async () => {
    cookieJar.set("token", await signToken({ userId: "admin-1", role: "SUPER_ADMIN" }));
    await refused(null);
  });
});

describe("vercel.json", () => {
  const { crons, ...rest } = JSON.parse(readFileSync("vercel.json", "utf8"));
  const paths: string[] = crons.map(({ path }: { path: string }) => path);

  it("only schedules the two cleanups, each once a day", () => {
    expect(Object.keys(rest)).toEqual(["$schema"]);
    expect(crons).toEqual([
      { path: "/api/cron/support-requests", schedule: "0 3 * * *" },
      { path: "/api/cron/organization-applications", schedule: "30 3 * * *" },
    ]);
  });

  it.each(paths)("%s exists", (path) => {
    expect(existsSync(`app${path}/route.ts`)).toBe(true);
  });

  it.each(paths)("%s is past the middleware, because Vercel does not follow redirects", (url) => {
    expect(unstable_doesMiddlewareMatch({ config, url, nextConfig: {} })).toBe(false);
  });
});
