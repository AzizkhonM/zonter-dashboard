import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as GET_ONE, PATCH } from "@/app/api/admin/support-requests/[id]/route";
import { GET } from "@/app/api/admin/support-requests/route";
import { POST as support } from "@/app/api/support/route";
import { REFUSALS } from "@/lib/account-access";
import { signToken, type JwtPayload } from "@/lib/jwt";
import { prisma } from "@/lib/prisma";
import { MAX_MESSAGE_LENGTH, MAX_SUBJECT_LENGTH } from "@/lib/support-request";
import en from "@/messages/en.json";
import ru from "@/messages/ru.json";
import uz from "@/messages/uz.json";
import { afterDouble, cookieJar } from "../support/doubles";
import { createUser, post, signTestToken } from "../support/helpers";
import { captureLogs, expectNoneOf } from "../support/logs";

const email = "private-person@zonter.test";
const admin = { userId: "admin-1", role: "SUPER_ADMIN" } as const;
const text = { subject: "Private subject", message: "Private message\nline two" };

const useToken = (token?: string) =>
  token ? cookieJar.set("token", token) : cookieJar.values.clear();

const read = (id: string) =>
  GET_ONE(new Request("http://localhost:3000/api/test"), { params: Promise.resolve({ id }) });

const close = (id: string, body: unknown = { status: "CLOSED" }) =>
  PATCH(
    new Request("http://localhost:3000/api/test", {
      method: "PATCH",
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) }
  );

let userId: string;
beforeEach(async () => {
  userId = (await createUser({ email, name: "Private Person" })).id;
});
afterEach(() => vi.restoreAllMocks());

const save = () => prisma.supportRequest.create({ data: { userId, ...text } });

describe("sending a request", () => {
  beforeEach(async () => useToken(await signToken({ userId, role: "USER" })));

  it("saves the trimmed text as open, without copying the name or email", async () => {
    const response = await support(
      post({ subject: `  ${text.subject} `, message: `${text.message}\n` })
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true });
    expect(await prisma.supportRequest.findMany()).toEqual([
      {
        id: expect.any(String),
        userId,
        ...text,
        status: "OPEN",
        closedAt: null,
        createdAt: expect.any(Date),
        updatedAt: expect.any(Date),
      },
    ]);
  });

  it.each([
    ["a short subject", { ...text, subject: " ab " }, "SUBJECT_TOO_SHORT"],
    ["a short message", { ...text, message: "short" }, "MESSAGE_TOO_SHORT"],
    ["a subject that is not text", { ...text, subject: ["abc"] }, "INVALID_REQUEST"],
    ["no message", { subject: text.subject }, "INVALID_REQUEST"],
    ["a long subject", { ...text, subject: "a".repeat(MAX_SUBJECT_LENGTH + 1) }, "INVALID_REQUEST"],
    ["a long message", { ...text, message: "a".repeat(MAX_MESSAGE_LENGTH + 1) }, "INVALID_REQUEST"],
  ])("refuses %s", async (_name, body, error) => {
    const response = await support(post(body));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error });
    expect(await prisma.supportRequest.count()).toBe(0);
    expect(afterDouble).not.toHaveBeenCalled();
  });

  it.each([
    ...["", "not json", `{"subject":"${text.subject}"`], // Malformed
    ...["null", "[]", JSON.stringify([text]), '"Private text"', "5", "true"], // Not an object
  ])("refuses the body %j", async (body) => {
    const logs = captureLogs();
    const response = await support(post(body));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "INVALID_REQUEST" });
    expect(await prisma.supportRequest.count()).toBe(0);
    expect(afterDouble).not.toHaveBeenCalled();
    expect(logs.lines).toEqual([]);
  });

  it("accepts the longest allowed text", async () => {
    const response = await support(
      post({
        subject: "a".repeat(MAX_SUBJECT_LENGTH),
        message: "a".repeat(MAX_MESSAGE_LENGTH),
      })
    );
    expect(response.status).toBe(200);
  });

  const sender = () => ({ userId, role: "USER" }) as const;

  it.each<[string, number, string, () => Promise<string | undefined>]>([
    ["no cookie", 401, "UNAUTHORIZED", async () => undefined],
    ["a malformed token", 401, "INVALID_TOKEN", async () => "not-a-token"],
    ["a forged token", 401, "INVALID_TOKEN", () => signTestToken(sender(), { secret: "another-secret" })],
    ["an expired token", 401, "INVALID_TOKEN", () => signTestToken(sender(), { expiresAt: Date.now() - 60_000 })],
    ["a missing account", 404, "USER_NOT_FOUND", () => signToken({ userId: "missing", role: "USER" })],
  ])("refuses %s", async (_who, status, error, token) => {
    useToken(await token());
    const logs = captureLogs();
    const response = await support(post(text));
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error });
    expect(await prisma.supportRequest.count()).toBe(0);
    expect(afterDouble).not.toHaveBeenCalled();
    expect(logs.lines).toEqual([]);
  });
});

describe("the Help page", () => {
  it.each(Object.entries({ en, ru, uz }))("has a text in %s for every error code", (_locale, messages) => {
    const source = readFileSync("app/api/support/route.ts", "utf8");
    const codes = [
      ...[...source.matchAll(/error: "([A-Z_]+)"/g)].map(([, code]) => code),
      ...Object.values(REFUSALS).map(({ error }) => error), // From requireAccountApi().
      "SERVER_ERROR", // From unexpectedError().
    ];
    const texts: Record<string, string> = messages.Dashboard.help.support.errors;
    expect(codes).toContain("INVALID_TOKEN");
    expect(codes.filter((code) => !texts[code]?.trim())).toEqual([]);
  });
});

describe("access", () => {
  const refused: [string, number, () => Promise<string | undefined>][] = [
    ["a visitor", 401, async () => undefined],
    ["a malformed token", 401, async () => "not-a-token"],
    ["an expired administrator", 401, () => signTestToken(admin, { expiresAt: Date.now() - 60_000 })],
    ["a forged administrator", 401, () => signTestToken(admin, { secret: "another-secret" })],
    ["a token without a role", 401, () => signTestToken({ userId } as JwtPayload)],
    ["the sender", 403, () => signToken({ userId, role: "USER" })],
    [
      "an organization owner",
      403,
      async () => {
        await prisma.organization.create({
          data: {
            name: "Club",
            slug: `club-${userId}`,
            type: "COMMUNITY",
            members: { create: { userId, role: "OWNER" } },
          },
        });
        return signToken({ userId, role: "USER" });
      },
    ],
  ];

  it.each(refused)("refuses %s", async (_who, status, token) => {
    const { id } = await save();
    useToken(await token());
    const findMany = vi.spyOn(prisma.supportRequest, "findMany");
    const findUnique = vi.spyOn(prisma.supportRequest, "findUnique");

    for (const response of [await GET(), await read(id), await close(id)]) {
      expect(response.status).toBe(status);
      expectNoneOf(await response.text(), { private: "Private", email, id });
    }
    expect(findMany).not.toHaveBeenCalled();
    expect(findUnique).not.toHaveBeenCalled();
    expect(await prisma.supportRequest.findFirst()).toMatchObject({
      status: "OPEN",
      closedAt: null,
    });
    await prisma.organization.deleteMany({ where: { slug: `club-${userId}` } });
  });
});

describe("an administrator", () => {
  beforeEach(async () => {
    await createUser({ id: admin.userId, role: admin.role, email: "admin@zonter.test" });
    useToken(await signToken(admin));
  });

  it("lists every request, newest first, without the message, email or closing date", async () => {
    const first = await save();
    const second = await save();
    await close(first.id);
    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const body = await response.text();
    expect(JSON.parse(body)).toEqual({
      success: true,
      requests: [
        { ...second, status: "OPEN" },
        { ...first, status: "CLOSED" },
      ].map(({ id, status, createdAt }) => ({
        id,
        subject: text.subject,
        status,
        createdAt: createdAt.toISOString(),
        sender: "Private Person",
      })),
    });
    expectNoneOf(body, { email, message: "Private message", userId });
  });

  it.each([null, ""])("lists the email only when the name is %j", async (name) => {
    await prisma.user.update({ where: { id: userId }, data: { name } });
    await save();
    expect((await (await GET()).json()).requests).toMatchObject([{ sender: email }]);
  });

  it("opens one request with its message, sender and closing date", async () => {
    const { id, createdAt } = await save();
    await prisma.supportRequest.create({ data: { userId, subject: "Other", message: "Other" } });
    const { closedAt } = (await (await close(id)).json()).request;

    const response = await read(id);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({
      success: true,
      request: {
        id,
        ...text,
        status: "CLOSED",
        closedAt,
        createdAt: createdAt.toISOString(),
        user: { name: "Private Person", email },
      },
    });
  });

  it("closes a request once and keeps its first closing date", async () => {
    const { id } = await save();
    const other = await save();
    const response = await close(id);
    expect(response.status).toBe(200);
    const { closedAt } = (await response.json()).request;
    expect(Math.abs(Date.now() - Date.parse(closedAt))).toBeLessThan(10_000);

    const again = await close(id);
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: "REQUEST_ALREADY_CLOSED" });
    const saved = await prisma.supportRequest.findUniqueOrThrow({ where: { id } });
    expect(saved).toMatchObject({ ...text, status: "CLOSED", closedAt: new Date(closedAt) });
    expect(await prisma.supportRequest.findUnique({ where: { id: other.id } })).toMatchObject({
      status: "OPEN",
    });
  });

  it("does not close a request when the read after the update fails", async () => {
    const { id } = await save();
    const before = await prisma.supportRequest.findUniqueOrThrow({ where: { id } });

    // The real transaction and the real update; only the read inside it fails.
    type Run = (tx: object) => Promise<unknown>;
    const transaction = prisma.$transaction.bind(prisma) as unknown as (run: Run) => Promise<unknown>;
    const replace = (target: object, name: string, value: unknown): object =>
      new Proxy(target, { get: (from, key) => (key === name ? value : Reflect.get(from, key)) });
    let statusAtRead: string | undefined;
    vi.spyOn(prisma, "$transaction").mockImplementationOnce(((run: Run) =>
      transaction((tx) => {
        const model = Reflect.get(tx, "supportRequest") as typeof prisma.supportRequest;
        const failing = async () => {
          statusAtRead = (await model.findUniqueOrThrow({ where: { id } })).status;
          throw new Error(`${email} ${text.message}`);
        };
        return run(replace(tx, "supportRequest", replace(model, "findUnique", failing)));
      })) as never);
    const logs = captureLogs();

    const response = await close(id);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "SERVER_ERROR" });
    expect(statusAtRead).toBe("CLOSED"); // The update had already run.
    expect(await prisma.supportRequest.findUniqueOrThrow({ where: { id } })).toEqual(before);
    expect(logs.lines).toHaveLength(1);
    expectNoneOf(logs.text(), { email, message: "Private" });

    expect((await close(id)).status).toBe(200); // Trying again works.
  });

  it.each([1, 2, 3, 4, 5])("lets only one of several simultaneous closings count (%i)", async () => {
    const { id } = await save();
    const responses = await Promise.all([close(id), close(id), close(id), close(id)]);
    expect(responses.map(({ status }) => status).sort()).toEqual([200, 409, 409, 409]);

    const saved = await prisma.supportRequest.findUniqueOrThrow({ where: { id } });
    for (const response of responses) {
      expect(await response.json()).toEqual(
        response.status === 200
          ? {
              success: true,
              request: { id, status: "CLOSED", closedAt: saved.closedAt!.toISOString() },
            }
          : { error: "REQUEST_ALREADY_CLOSED" }
      );
    }
  });

  it.each([["not json"], ["null"], [{}], [{ status: "OPEN" }]])(
    "cannot change anything else: %s",
    async (body) => {
      const { id } = await save();
      expect((await close(id, body)).status).toBe(400);
      expect(await prisma.supportRequest.findFirst()).toMatchObject({ ...text, status: "OPEN" });
    }
  );

  it("gets 404 for an unknown request", async () => {
    const response = await read("missing");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    for (const answer of [response, await close("missing")]) {
      expect(answer.status).toBe(404);
      expect(await answer.json()).toEqual({ error: "REQUEST_NOT_FOUND" });
    }
  });

  it("still sees a request after its account is deleted, without name or email", async () => {
    const { id } = await save();
    await prisma.user.delete({ where: { id: userId } });
    const list = await (await GET()).text();
    const one = await (await read(id)).text();
    expect(JSON.parse(list).requests).toMatchObject([{ id, sender: null }]);
    expect(JSON.parse(one).request).toMatchObject({ ...text, user: null });
    expectNoneOf(list + one, { email, name: "Private Person" });
  });

  it("gets a safe error when the database fails", async () => {
    const failure = new Error(`${email} ${text.message}`);
    vi.spyOn(prisma.supportRequest, "findMany").mockRejectedValue(failure);
    vi.spyOn(prisma.supportRequest, "findUnique").mockRejectedValue(failure);
    vi.spyOn(prisma, "$transaction").mockRejectedValue(failure);
    const logs = captureLogs();
    for (const response of [await GET(), await read("any"), await close("any")]) {
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "SERVER_ERROR" });
    }
    expect(logs.lines).toHaveLength(3);
    expectNoneOf(logs.text(), { email, message: "Private" });
  });
});
