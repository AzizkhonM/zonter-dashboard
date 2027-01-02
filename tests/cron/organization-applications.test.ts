import { DeleteObjectCommand } from "@aws-sdk/client-s3";
import type { Prisma } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/cron/organization-applications/route";
import { signToken } from "@/lib/jwt";
import { prisma } from "@/lib/prisma";
import { r2 } from "@/lib/r2";
import { afterDouble, cookieJar, fetchDouble, sendMail } from "../support/doubles";
import { createUser } from "../support/helpers";
import { captureLogs, expectNoneOf } from "../support/logs";

const secret = "test-only-cron-secret";
const now = "2026-12-30T03:30:00.000Z";
const longAgo = "2020-01-02T00:00:00.000Z";
const newKey = (extension = "png") => `organization-logo/${crypto.randomUUID()}.${extension}`;

const run = (authorization: string | null = `Bearer ${secret}`) =>
  GET(
    new Request("http://localhost:3000/api/cron/organization-applications", {
      headers: authorization === null ? {} : { authorization },
    })
  );
const summary = async () => (await run()).json();
const result = (processed: number, deleted: number, failed = 0) => ({
  success: failed === 0,
  processed,
  deleted,
  failed,
});

const save = (
  name: string,
  reviewedAt: string | null = longAgo,
  data: Partial<Prisma.OrganizationRequestUncheckedCreateInput> = {}
) =>
  prisma.organizationRequest.create({
    data: {
      name,
      type: "COMMUNITY",
      status: "REJECTED",
      reviewedAt,
      createdAt: "2019-01-01T00:00:00.000Z", // Old on purpose: only reviewedAt counts.
      ...data,
    },
  });

const left = async () =>
  (await prisma.organizationRequest.findMany({ orderBy: { name: "asc" } })).map(({ name }) => name);

/** The files in the storage. Deleting a missing one succeeds, as in R2. */
const files = new Set<string>();
const send = vi.fn();
const deletedKeys = () => send.mock.calls.map(([command]) => command.input.Key);

beforeEach(() => {
  vi.stubEnv("CRON_SECRET", secret);
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(now) });
  files.clear();
  send.mockReset().mockImplementation(async (command: DeleteObjectCommand) => {
    expect(command).toBeInstanceOf(DeleteObjectCommand);
    expect(command.input.Bucket).toBe("test-r2-bucket");
    files.delete(command.input.Key!);
    return {};
  });
  vi.spyOn(r2, "send").mockImplementation(send as never);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function upload(extension?: string) {
  const key = newKey(extension);
  files.add(key);
  return key;
}

describe("which applications are deleted", () => {
  it("only those rejected at least 12 months ago", async () => {
    await save("long ago");
    await save("just expired", "2025-12-30T03:30:00.000Z");
    await save("keep: one millisecond left", "2025-12-30T03:30:00.001Z");
    await save("keep: rejected today", now);
    await save("keep: approved", longAgo, { status: "APPROVED", logoUrl: upload() });
    await save("keep: pending", null, { status: "PENDING", logoUrl: upload() });
    // These two should not exist, but must be safe if they ever do.
    await save("keep: pending with an old date", longAgo, { status: "PENDING", logoUrl: upload() });
    await save("keep: rejected without a date", null, { logoUrl: upload() });

    expect(await summary()).toEqual(result(2, 2));
    expect(await left()).toEqual([
      "keep: approved",
      "keep: one millisecond left",
      "keep: pending",
      "keep: pending with an old date",
      "keep: rejected today",
      "keep: rejected without a date",
    ]);
    expect(send).not.toHaveBeenCalled();
    expect(files.size).toBe(4);
  });

  it.each([
    // [today, rejected, deleted?]
    ["2028-02-29T03:30:00Z", "2027-02-28T03:30:00Z", true],
    ["2028-02-29T03:30:00Z", "2027-03-01T02:00:00Z", false],
    ["2029-02-28T03:30:00Z", "2028-02-29T02:00:00Z", false],
    ["2029-02-28T23:59:59.998Z", "2028-02-29T23:59:59.999Z", false],
    ["2029-03-01T03:30:00Z", "2028-02-29T23:59:59.999Z", true],
  ])("is never early around a leap day: on %s, rejected %s → %s", async (today, rejected, gone) => {
    vi.setSystemTime(new Date(today));
    await save("application", rejected);
    await run();
    expect(await left()).toEqual(gone ? [] : ["application"]);
  });

  it("touches nothing else and sends nothing", async () => {
    const user = await createUser();
    await save("expired", longAgo, { userId: user.id, reviewedById: user.id });
    await prisma.notification.create({
      data: { userId: user.id, type: "ORGANIZATION_REJECTED", metadata: {} },
    });
    await prisma.supportRequest.create({
      data: { subject: "Subject", message: "Text", status: "CLOSED", closedAt: longAgo },
    });
    expect(await summary()).toEqual(result(1, 1));
    expect(await prisma.user.count()).toBe(1);
    expect(await prisma.notification.count()).toBe(1);
    expect(await prisma.supportRequest.count()).toBe(1);
    for (const double of [fetchDouble, sendMail, afterDouble]) expect(double).not.toHaveBeenCalled();
  });
});

describe("the logo", () => {
  it.each(["png", "jpg", "webp"])("%s is deleted before its application", async (extension) => {
    const logoUrl = upload(extension);
    const other = upload();
    await save("expired", longAgo, { logoUrl });
    send.mockImplementationOnce(async (command: DeleteObjectCommand) => {
      expect(await left()).toEqual(["expired"]);
      files.delete(command.input.Key!);
    });
    expect(await summary()).toEqual(result(1, 1));
    expect(deletedKeys()).toEqual([logoUrl]);
    expect([...files]).toEqual([other]);
    expect(await left()).toEqual([]);
  });

  it("stays with its application when the storage fails, and both go on the next run", async () => {
    const logoUrl = upload();
    await save("expired", longAgo, { logoUrl });
    captureLogs();
    send.mockRejectedValueOnce(new Error("Storage is down"));
    expect(await summary()).toEqual(result(1, 0, 1));
    expect(await left()).toEqual(["expired"]);
    expect(await summary()).toEqual(result(1, 1));
    expect(await left()).toEqual([]);
    expect(files.size).toBe(0);
  });

  it("is not waited for longer than 10 seconds", async () => {
    await save("expired", longAgo, { logoUrl: upload() });
    captureLogs();
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValue(AbortSignal.abort(new DOMException("Too slow", "TimeoutError")));
    send.mockImplementationOnce(async (_command, { abortSignal }) => abortSignal.throwIfAborted());
    expect(await summary()).toEqual(result(1, 0, 1));
    expect(timeout).toHaveBeenCalledExactlyOnceWith(10_000);
    expect(await left()).toEqual(["expired"]);
  });

  it("may already be gone when the database failed the first time", async () => {
    await save("expired", longAgo, { logoUrl: upload() });
    captureLogs();
    vi.spyOn(prisma.organizationRequest, "deleteMany").mockRejectedValueOnce(new Error("Database is down"));
    expect(await summary()).toEqual(result(1, 0, 1));
    expect(files.size).toBe(0);
    expect(await left()).toEqual(["expired"]);
    expect(await summary()).toEqual(result(1, 1));
    expect(await left()).toEqual([]);
  });

  it("stays when an organization uses it, also when two expired applications share it", async () => {
    const logoUrl = upload();
    await prisma.organization.create({
      data: { name: "Club", slug: `club-${crypto.randomUUID()}`, type: "COMMUNITY", logoUrl },
    });
    await save("expired 1", longAgo, { logoUrl });
    await save("expired 2", longAgo, { logoUrl });
    expect(await summary()).toEqual(result(2, 2));
    expect(send).not.toHaveBeenCalled();
    expect([...files]).toEqual([logoUrl]);
    expect(await left()).toEqual([]);
    await prisma.organization.deleteMany({ where: { logoUrl } });
  });

  const kept: [string, string | null, "PENDING" | "APPROVED" | "REJECTED"][] = [
    ["a pending application", null, "PENDING"],
    ["an approved application", longAgo, "APPROVED"],
    ["an application rejected one millisecond too late", "2025-12-30T03:30:00.001Z", "REJECTED"],
    ["a rejected application without a date", null, "REJECTED"],
  ];

  it.each(kept)("stays when %s uses it, also with simultaneous runs", async (name, reviewedAt, status) => {
    const logoUrl = upload();
    await save(name, reviewedAt, { status, logoUrl });
    await save("expired 1", longAgo, { logoUrl });
    await save("expired 2", longAgo, { logoUrl });
    const results = await Promise.all([summary(), summary(), summary()]);
    expect(results.reduce((sum, { deleted }) => sum + deleted, 0)).toBe(2);
    expect(results.every(({ success }) => success)).toBe(true);
    expect(send).not.toHaveBeenCalled();
    expect([...files]).toEqual([logoUrl]);
    expect(await left()).toEqual([name]);
  });

  it.each([1, 3])("is deleted when only expired applications share it (runs at once: %i)", async (runs) => {
    const logoUrl = upload();
    // More than one batch.
    for (let i = 0; i < 12; i++) await save(`expired ${i}`, longAgo, { logoUrl });
    const results = await Promise.all(Array.from({ length: runs }, summary));
    expect(results.reduce((sum, { deleted }) => sum + deleted, 0)).toBe(12);
    expect(results.every(({ success }) => success)).toBe(true);
    expect(new Set(deletedKeys())).toEqual(new Set([logoUrl]));
    expect(files.size).toBe(0);
    expect(await left()).toEqual([]);
  });

  it("is deleted when two applications share it and both check before either is deleted", async () => {
    const logoUrl = upload();
    await save("expired 1", longAgo, { logoUrl });
    await save("expired 2", longAgo, { logoUrl });
    // Holds back the first deletion until the second one is ready too.
    const deleteMany = prisma.organizationRequest.deleteMany.bind(prisma.organizationRequest);
    let release = () => {};
    const bothReady = new Promise<void>((resolve) => (release = resolve));
    let ready = 0;
    vi.spyOn(prisma.organizationRequest, "deleteMany").mockImplementation((async (args: never) => {
      if (++ready === 2) release();
      await bothReady;
      return deleteMany(args);
    }) as never);
    expect(await summary()).toEqual(result(2, 2));
    expect(files.size).toBe(0);
    expect(await left()).toEqual([]);
  });

  it("can fail for one of two applications that share it, and is retried", async () => {
    const logoUrl = upload();
    await save("expired 1", longAgo, { logoUrl });
    await save("expired 2", longAgo, { logoUrl });
    captureLogs();
    send.mockRejectedValueOnce(new Error("Storage is down"));
    expect(await summary()).toEqual(result(2, 1, 1));
    expect(await summary()).toEqual(result(1, 1));
    expect(files.size).toBe(0);
    expect(await left()).toEqual([]);
  });

  const uuid = crypto.randomUUID();
  it.each([
    "https://example.com/logo.png",
    `https://example.com/organization-logo/${uuid}.png`,
    `/organization-logo/${uuid}.png`,
    `demos/${uuid}.png`,
    "organization-logo/",
    "organization-logo/logo.png",
    `organization-logo/../demos/${uuid}.png`,
    `organization-logo/${uuid}.png/other`,
    `organization-logo/${uuid}.png\n`,
    `organization-logo/${uuid}.svg`,
  ])("is never deleted when its name is not ours: %j", async (logoUrl) => {
    await save("expired", longAgo, { logoUrl });
    const logs = captureLogs();
    expect(await summary()).toEqual(result(1, 0, 1));
    expect(send).not.toHaveBeenCalled();
    expect(await left()).toEqual(["expired"]);
    expect(logs.text()).toContain('"code":"UNKNOWN_LOGO_KEY"');
    expectNoneOf(logs.text(), { logoUrl });
  });
});

describe("a run", () => {
  it("continues after failures, over several batches", async () => {
    const applications = await Promise.all(
      Array.from({ length: 23 }, (_, index) =>
        save(`application ${String(index).padStart(2, "0")}`, longAgo, { logoUrl: upload() })
      )
    );
    // The whole first batch and one later application fail.
    const sorted = applications.sort((a, b) => (a.id < b.id ? -1 : 1));
    const failing = [...sorted.slice(0, 10), sorted[15]];
    const keys = new Set(failing.map(({ logoUrl }) => logoUrl));
    captureLogs();
    const works = send.getMockImplementation()!;
    send.mockImplementation(async (command) => {
      if (keys.has(command.input.Key)) throw new Error("Storage is down");
      return works(command);
    });
    expect(await summary()).toEqual(result(23, 12, 11));
    expect(send).toHaveBeenCalledTimes(23); // Each one is tried once.
    expect(await left()).toEqual(failing.map(({ name }) => name).sort());

    send.mockImplementation(works);
    expect(await summary()).toEqual(result(11, 11));
    expect(files.size).toBe(0);
  });

  it("can be repeated, and at the same time as others", async () => {
    const kept = upload();
    await save("keep", "2026-06-01T00:00:00.000Z", { logoUrl: kept });
    for (let i = 0; i < 12; i++) await save(`expired ${i}`, longAgo, { logoUrl: upload() });

    const results = await Promise.all([summary(), summary(), summary()]);
    expect(results.reduce((sum, { deleted }) => sum + deleted, 0)).toBe(12);
    expect(results.every(({ success, failed }) => success && failed === 0)).toBe(true);
    expect(await left()).toEqual(["keep"]);
    expect([...files]).toEqual([kept]);
    expect(await summary()).toEqual(result(0, 0));
  });

  it("logs nothing on success and nothing private on failure", async () => {
    const user = await createUser({ email: "private-person@zonter.test", name: "Private Person" });
    const logoUrl = upload();
    const application = await save("Private Club", longAgo, {
      userId: user.id,
      logoUrl,
      description: "Private description",
      reason: "Private reason",
      reviewNote: "Private note",
    });
    const secrets = { private: "Private", email: user.email, user: user.id, id: application.id, logoUrl, secret };
    const error = new Error(Object.values(secrets).join(" "));
    const logs = captureLogs();

    send.mockRejectedValueOnce(error);
    const first = await run();
    vi.spyOn(prisma.organizationRequest, "deleteMany").mockRejectedValueOnce(error);
    const second = await run();
    vi.spyOn(prisma.organizationRequest, "findMany").mockRejectedValueOnce(error);
    const third = await run();

    expect([first.status, second.status, third.status]).toEqual([200, 200, 500]);
    expect(logs.lines).toHaveLength(3);
    for (const line of logs.lines) expect(line).toMatch(/^ORGANIZATION_APPLICATION_CLEANUP_ERROR \{/);
    for (const response of [first, second]) expectNoneOf(await response.text(), secrets);
    expect(await third.json()).toEqual({ error: "SERVER_ERROR" });
    expectNoneOf(logs.text(), secrets);

    expect(await summary()).toEqual(result(1, 1));
    expect(logs.lines).toHaveLength(3);
  });
});

describe("access", () => {
  const refused = async (authorization: string | null) => {
    await save("expired", longAgo, { logoUrl: upload() });
    const response = await run(authorization);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "UNAUTHORIZED" });
    expect(await left()).toEqual(["expired"]);
    expect(send).not.toHaveBeenCalled();
  };

  it.each([
    ["nothing", null],
    ["no secret", "Bearer "],
    ["a wrong secret", "Bearer another-cron-secret!"],
    ["the secret alone", secret],
    ["a longer secret", `Bearer ${secret}x`],
    ["another scheme", `Basic ${secret}`],
  ])("refuses %s", async (_name, authorization) => refused(authorization));

  it.each([
    [undefined, "Bearer undefined"],
    ["", "Bearer "],
  ])("refuses everybody while CRON_SECRET is %j", async (value, authorization) => {
    vi.stubEnv("CRON_SECRET", value);
    await refused(authorization);
  });

  it("refuses a signed-in administrator without the secret", async () => {
    cookieJar.set("token", await signToken({ userId: "admin-1", role: "SUPER_ADMIN" }));
    await refused(null);
  });
});
