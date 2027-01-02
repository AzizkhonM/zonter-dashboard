import type { OrganizationStatus } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PATCH } from "@/app/api/admin/organizations/[slug]/route";
import { signToken } from "@/lib/jwt";
import { prisma } from "@/lib/prisma";
import { cookieJar, sendMail } from "../support/doubles";
import { createUser } from "../support/helpers";
import { captureLogs, expectNoneOf } from "../support/logs";

const slug = "private-club";
const email = "owner@zonter.test";
const name = "Private Club";
const reason = "Private reason";

let ownerId: string;

beforeEach(async () => {
  await prisma.organization.deleteMany(); // Other files may leave some.
  const admin = await createUser({ email: "admin@zonter.test", role: "SUPER_ADMIN" });
  ownerId = (await createUser({ email })).id;
  cookieJar.set("token", await signToken({ userId: admin.id, role: "SUPER_ADMIN" }));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await prisma.organization.deleteMany();
});

const save = (status: OrganizationStatus = "ACTIVE") =>
  prisma.organization.create({
    data: {
      name,
      slug,
      type: "COMMUNITY",
      locale: "EN",
      status,
      members: { create: { userId: ownerId, role: "OWNER" } },
    },
  });
const saved = () => prisma.organization.findUniqueOrThrow({ where: { slug } });
const notifications = () => prisma.notification.findMany({ select: { userId: true, type: true, metadata: true } });

const sendRaw = (body: string) =>
  PATCH(
    new Request(`http://localhost:3000/api/admin/organizations/${slug}`, { method: "PATCH", body }),
    { params: Promise.resolve({ slug }) }
  );
/** The page shows an active organization, unless another status is given. */
const change = (status: string, expectedStatus: unknown = "ACTIVE", why: unknown = reason) =>
  sendRaw(JSON.stringify({ status, expectedStatus, reason: why }));

const types = {
  SUSPENDED: "ORGANIZATION_SUSPENDED",
  ARCHIVED: "ORGANIZATION_ARCHIVED",
  ACTIVE: "ORGANIZATION_RESTORED",
} as const;

/** An error like Prisma's, with the private data in it. */
const privateFailure = () =>
  Object.assign(new Error(`Invalid call for ${email} ${ownerId} ${name} ${reason}`), { code: "P2003" });

function expectSafeLog(logs: ReturnType<typeof captureLogs>, ...events: string[]) {
  expect(logs.lines).toHaveLength(events.length);
  events.forEach((event, index) => expect(logs.lines[index]).toContain(event));
  expectNoneOf(logs.text(), { email, ownerId, name, reason });
}

describe("a status change", () => {
  it.each([
    ["ACTIVE", "SUSPENDED"],
    ["ACTIVE", "ARCHIVED"],
    ["SUSPENDED", "ACTIVE"],
    ["SUSPENDED", "ARCHIVED"],
    ["ARCHIVED", "ACTIVE"],
  ] as const)("from %s to %s is saved, and the owner is told", async (from, to) => {
    const before = await save(from);
    const response = await change(to, from);
    const after = await saved();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      success: true,
      organization: { id: before.id, name, slug, status: to, updatedAt: after.updatedAt.toISOString() },
    });
    expect(after).toEqual({ ...before, status: to, updatedAt: expect.any(Date) });
    expect(after.updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime());
    expect(await notifications()).toEqual([
      {
        userId: ownerId,
        type: types[to],
        metadata: { organizationName: name, ...(to !== "ACTIVE" && { reason }) },
      },
    ]);
    expect(sendMail).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ to: email }));
  });

  it.each([
    ["ARCHIVED", "SUSPENDED", reason, "INVALID_STATUS_TRANSITION"],
    ["ACTIVE", "ACTIVE", reason, "STATUS_ALREADY_SET"],
    ["ACTIVE", "DELETED", reason, "INVALID_STATUS"],
    ["ACTIVE", "SUSPENDED", "  ", "REASON_REQUIRED"],
    ["ACTIVE", "ARCHIVED", 5, "REASON_REQUIRED"],
  ] as const)("from %s to %s with reason %j is refused", async (from, to, why, error) => {
    const before = await save(from);
    const response = await change(to, from, why);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error });
    expect(await saved()).toEqual(before);
    expect(await notifications()).toEqual([]);
    expect(sendMail).not.toHaveBeenCalled();
  });

  it.each(["null", "[]", '[{"status":"SUSPENDED"}]', '"SUSPENDED"', "5", "true", "{", ""])(
    "with the body %s is refused",
    async (body) => {
      const before = await save();
      const logs = captureLogs();
      const response = await sendRaw(body);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "INVALID_REQUEST_BODY" });
      expect(await saved()).toEqual(before);
      expect(logs.lines).toEqual([]);
    }
  );

  it("with an empty object is still an invalid status", async () => {
    await save();
    expect(await (await sendRaw("{}")).json()).toEqual({ error: "INVALID_STATUS" });
  });
});

describe("a status change from an outdated page", () => {
  it.each([
    ["SUSPENDED", "ACTIVE", "ARCHIVED"], // Allowed from both, so only the check stops it.
    ["ACTIVE", "SUSPENDED", "ARCHIVED"],
    ["SUSPENDED", "ARCHIVED", "ACTIVE"],
    ["ARCHIVED", "SUSPENDED", "ACTIVE"],
    ["SUSPENDED", "ACTIVE", "SUSPENDED"],
    ["ARCHIVED", "ACTIVE", "SUSPENDED"],
  ] as const)("is refused: it is %s, the page shows %s and asks for %s", async (current, shown, wanted) => {
    const before = await save(current);
    const response = await change(wanted, shown);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "STATUS_CHANGED_CONCURRENTLY" });
    expect(await saved()).toEqual(before);
    expect(await notifications()).toEqual([]);
    expect(sendMail).not.toHaveBeenCalled();
  });

  it("is refused too when the status changes just after the check", async () => {
    await save();
    const transaction = prisma.$transaction.bind(prisma) as (run: unknown) => Promise<unknown>;
    vi.spyOn(prisma, "$transaction").mockImplementationOnce((async (run: unknown) => {
      await prisma.organization.update({ where: { slug }, data: { status: "SUSPENDED" } });
      return transaction(run);
    }) as never);
    const response = await change("ARCHIVED");
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "STATUS_CHANGED_CONCURRENTLY" });
    expect((await saved()).status).toBe("SUSPENDED");
    expect(await notifications()).toEqual([]);
    expect(sendMail).not.toHaveBeenCalled();
  });

  it.each([undefined, null, "", "active", "DELETED", 1, ["ACTIVE"], { status: "ACTIVE" }])(
    "is an invalid request when the shown status is %j",
    async (expectedStatus) => {
      const before = await save();
      const response = await sendRaw(JSON.stringify({ status: "SUSPENDED", expectedStatus, reason }));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "INVALID_REQUEST_BODY" });
      expect(await saved()).toEqual(before);
      expect(await notifications()).toEqual([]);
      expect(sendMail).not.toHaveBeenCalled();
    }
  );
});

describe("two status changes at the same moment", () => {
  /** Both requests read the organization before either may continue. */
  function readTogether() {
    const read = prisma.organization.findUnique.bind(prisma.organization) as (
      args: unknown
    ) => Promise<unknown>;
    let arrived = 0;
    let open = () => {};
    const both = new Promise<void>((resolve) => (open = resolve));
    vi.spyOn(prisma.organization, "findUnique").mockImplementation((async (args: unknown) => {
      const result = await read(args);
      if (++arrived === 2) open();
      await both;
      return result;
    }) as never);
  }

  const pairs = [
    ["ACTIVE", "SUSPENDED", "ARCHIVED"],
    ["ACTIVE", "ARCHIVED", "SUSPENDED"],
    ["ACTIVE", "SUSPENDED", "SUSPENDED"],
    ["SUSPENDED", "ACTIVE", "ARCHIVED"],
    ["SUSPENDED", "ARCHIVED", "ACTIVE"],
    ["ARCHIVED", "ACTIVE", "ACTIVE"],
  ] as const;

  it.each([...pairs, ...pairs])("from %s to %s and %s: only one counts", async (from, first, second) => {
    await save(from);
    readTogether();
    const responses = await Promise.all([
      change(first, from, "First"),
      change(second, from, "Second"),
    ]);
    expect(responses.map(({ status }) => status).sort()).toEqual([200, 409]);

    const winner = responses.findIndex(({ status }) => status === 200);
    expect(await responses[1 - winner].json()).toEqual({ error: "STATUS_CHANGED_CONCURRENTLY" });

    const status = [first, second][winner];
    expect((await responses[winner].json()).organization.status).toBe(status);
    expect((await saved()).status).toBe(status);
    expect(await notifications()).toEqual([
      {
        userId: ownerId,
        type: types[status],
        metadata: {
          organizationName: name,
          ...(status !== "ACTIVE" && { reason: ["First", "Second"][winner] }),
        },
      },
    ]);
    expect(sendMail).toHaveBeenCalledOnce();
  });
});

describe("a status change with a failure", () => {
  const changed = async (response: Response) => {
    expect(response.status).toBe(200);
    expect((await response.json()).organization.status).toBe("SUSPENDED");
    expect((await saved()).status).toBe("SUSPENDED");
    expect(sendMail).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ to: email }));
  };

  it("still sends the email when the notification fails", async () => {
    await save();
    vi.spyOn(prisma.notification, "create").mockRejectedValueOnce(privateFailure());
    const logs = captureLogs();
    await changed(await change("SUSPENDED"));
    expect(await notifications()).toEqual([]);
    expectSafeLog(logs, "ORGANIZATION_STATUS_NOTIFICATION_ERROR");
  });

  it("is kept when the email fails", async () => {
    await save();
    sendMail.mockRejectedValueOnce(privateFailure());
    const logs = captureLogs();
    await changed(await change("SUSPENDED"));
    expect(await notifications()).toHaveLength(1);
    expectSafeLog(logs, "ORGANIZATION_STATUS_EMAIL_ERROR");
  });

  type Run = (tx: object) => Promise<unknown>;
  const realTransaction = () =>
    prisma.$transaction.bind(prisma) as unknown as (run: Run) => Promise<unknown>;

  it("is undone when its read fails", async () => {
    const before = await save();
    const transaction = realTransaction();
    const replace = (target: object, key: string, value: unknown): object =>
      new Proxy(target, { get: (from, name) => (name === key ? value : Reflect.get(from, name)) });
    vi.spyOn(prisma, "$transaction").mockImplementationOnce(((run: Run) =>
      transaction((tx) => {
        const failing = async () => {
          throw privateFailure();
        };
        const model = replace(Reflect.get(tx, "organization"), "findUniqueOrThrow", failing);
        return run(replace(tx, "organization", model));
      })) as never);
    const logs = captureLogs();

    const response = await change("SUSPENDED");
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "SERVER_ERROR" });
    expect(await saved()).toEqual(before);
    expect(await notifications()).toEqual([]);
    expect(sendMail).not.toHaveBeenCalled();
    expectSafeLog(logs, "PATCH_ADMIN_ORGANIZATION_ERROR");
  });

  it("reads nothing from the database once it is saved", async () => {
    await save();
    const transaction = realTransaction();
    const late: string[] = [];
    const reads = ["findUnique", "findUniqueOrThrow", "findFirst", "findFirstOrThrow", "findMany"] as const;
    type Reads = Record<(typeof reads)[number], () => Promise<unknown>>;
    const saving = vi.spyOn(prisma, "$transaction").mockImplementationOnce((async (run: Run) => {
      const result = await transaction(run);
      for (const model of ["user", "organization", "organizationMember", "notification"] as const) {
        for (const method of reads) {
          vi.spyOn(prisma[model] as unknown as Reads, method).mockImplementation(async () => {
            late.push(`${model}.${method}`);
            throw privateFailure();
          });
        }
      }
      return result;
    }) as never);

    const response = await change("SUSPENDED");
    expect(saving).toHaveBeenCalledOnce();
    expect(late).toEqual([]);
    vi.restoreAllMocks(); // Reading works again, for the checks below.
    await changed(response);
    expect(await notifications()).toHaveLength(1);
  });
});
