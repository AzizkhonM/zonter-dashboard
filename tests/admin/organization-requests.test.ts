import type { OrganizationRequestStatus } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as review } from "@/app/api/admin/organization-requests/[id]/route";
import { GET as list } from "@/app/api/admin/organization-requests/route";
import { POST as apply } from "@/app/api/organizations/route";
import { signToken } from "@/lib/jwt";
import { prisma } from "@/lib/prisma";
import en from "@/messages/en.json";
import ru from "@/messages/ru.json";
import uz from "@/messages/uz.json";
import { cookieJar, sendMail } from "../support/doubles";
import { createUser, post } from "../support/helpers";
import { captureLogs, expectNoneOf } from "../support/logs";

const email = "applicant@zonter.test";
const reviewedAt = new Date("2026-10-01T10:00:00.000Z");
const content = {
  name: "Private Club",
  description: "Private description",
  logoUrl: "organization-logo/private.png",
  type: "COMMUNITY",
  locale: "EN",
  affiliatedOrganization: "Private University",
  website: "https://club.zonter.test",
  country: "Uzbekistan",
  region: "tashkent",
  city: "Tashkent",
  reason: "Private reason",
} as const;

let adminId: string;
let applicantId: string;

beforeEach(async () => {
  await prisma.organization.deleteMany(); // Other files may leave some.
  adminId = (await createUser({ email: "admin@zonter.test", role: "SUPER_ADMIN" })).id;
  applicantId = (await createUser({ email, name: "Private Person" })).id;
  cookieJar.set("token", await signToken({ userId: adminId, role: "SUPER_ADMIN" }));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await prisma.organization.deleteMany();
});

const save = (status: OrganizationRequestStatus = "PENDING", userId: string | null = applicantId) =>
  prisma.organizationRequest.create({
    data: {
      userId,
      ...content,
      status,
      ...(status !== "PENDING" && { reviewedAt, reviewedById: adminId, reviewNote: "Private note" }),
    },
  });

const saved = (id: string) => prisma.organizationRequest.findUniqueOrThrow({ where: { id } });

const send = (id: string, body: object) =>
  review(post(body), { params: Promise.resolve({ id }) });
const approve = (id: string) => send(id, { action: "approve" });
const reject = (id: string) => send(id, { action: "reject", reviewNote: "Not now" });

const deleteApplicant = () => prisma.user.delete({ where: { id: applicantId } });

const created = async () => ({
  organizations: await prisma.organization.count(),
  members: await prisma.organizationMember.count(),
  notifications: await prisma.notification.count(),
  emails: sendMail.mock.calls.length,
});
const nothing = { organizations: 0, members: 0, notifications: 0, emails: 0 };

describe("deleting an account", () => {
  it("keeps the applicant's applications in every status, without the account", async () => {
    const before = [await save("PENDING"), await save("APPROVED"), await save("REJECTED")];
    await deleteApplicant();
    for (const application of before) {
      // Everything else, also updatedAt, is exactly as it was.
      expect(await saved(application.id)).toEqual({ ...application, userId: null });
    }
  });

  it("keeps the review date when the reviewer is deleted", async () => {
    const before = [await save("APPROVED"), await save("REJECTED")];
    await prisma.user.delete({ where: { id: adminId } });
    for (const application of before) {
      expect(await saved(application.id)).toEqual({ ...application, reviewedById: null });
    }
  });
});

describe("an application without an account", () => {
  it("is listed with all its content next to the others", async () => {
    const { id } = await save("REJECTED");
    await deleteApplicant();
    const other = await createUser({ email: "other@zonter.test", name: "Other" });
    await save("PENDING", other.id);

    const response = await list();
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(JSON.parse(body).requests).toMatchObject([
      { user: { id: other.id, name: "Other", email: "other@zonter.test" } },
      {
        id,
        name: content.name,
        logoUrl: content.logoUrl,
        status: "REJECTED",
        reviewedAt: reviewedAt.toISOString(),
        user: null,
      },
    ]);
    expectNoneOf(body, { email, applicantId, name: "Private Person" });
  });

  it("cannot be approved, and nothing is created", async () => {
    const application = await save();
    await deleteApplicant();
    const before = await saved(application.id);

    const response = await approve(application.id);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "APPLICANT_NOT_FOUND" });
    expect(await saved(application.id)).toEqual(before);
    expect(await created()).toEqual(nothing);
  });

  it("can be rejected, without a notification or email", async () => {
    const { id } = await save();
    await deleteApplicant();
    const logs = captureLogs();

    const response = await reject(id);
    expect(response.status).toBe(200);
    expect(await saved(id)).toMatchObject({
      ...content,
      userId: null,
      status: "REJECTED",
      reviewedById: adminId,
      reviewedAt: expect.any(Date),
      reviewNote: "Not now",
    });
    expect(await created()).toEqual(nothing);
    expect(logs.lines).toEqual([]);

    expect(await (await approve(id)).json()).toEqual({ error: "REQUEST_ALREADY_REVIEWED" });
  });

  it.each(Object.entries({ en, ru, uz }))("has its texts in %s", (_locale, messages) => {
    expect(messages.Admin.organizationRequests.values.deletedUser).toBeTruthy();
    expect(messages.common.organization.errors.APPLICANT_NOT_FOUND).toBeTruthy();
  });
});

describe("a normal review", () => {
  it("approves once, with an organization, its owner, a notification and an email", async () => {
    const { id } = await save();
    const response = await approve(id);
    expect(response.status).toBe(200);
    const { request } = await response.json();
    expect(request).toEqual({ id, status: "APPROVED", reviewedAt: expect.any(String) });
    expect(await saved(id)).toMatchObject({
      ...content,
      userId: applicantId,
      status: "APPROVED",
      reviewedById: adminId,
      reviewedAt: new Date(request.reviewedAt),
    });
    expect(await prisma.organization.findMany({ include: { members: true } })).toMatchObject([
      { name: content.name, logoUrl: content.logoUrl, members: [{ userId: applicantId, role: "OWNER" }] },
    ]);
    const after = { organizations: 1, members: 1, notifications: 1, emails: 1 };
    expect(await created()).toEqual(after);

    for (const again of [await approve(id), await reject(id)]) expect(again.status).toBe(409);
    expect(await created()).toEqual(after);
  });

  it.each([
    ["Лига Студентов", "RU", "liga-studentov"],
    ["Ўзбекистон Клуби", "UZ", "ozbekiston-klubi"],
    ["Слоўнік", "BY", "slounik"],
  ])("approves the Cyrillic name %s from %s as %s", async (name, country, slug) => {
    const { id } = await save();
    await prisma.organizationRequest.update({ where: { id }, data: { name, country } });
    const response = await approve(id);
    expect(response.status).toBe(200);
    expect((await response.json()).organization).toMatchObject({ name, slug });
    expect(await prisma.organization.findMany({ include: { members: true } })).toMatchObject([
      { name, slug, members: [{ userId: applicantId, role: "OWNER" }] },
    ]);
  });

  it("numbers equal slugs and leaves existing ones alone", async () => {
    const existing = await prisma.organization.create({
      data: { name: "CS2 Клуб", slug: "cs2", type: "COMMUNITY" }, // Made by the old rule.
    });
    const slugs = [];
    for (const name of ["Клуб", "Klub", "КЛУБ!", "CS2 Клуб", "CS2"]) {
      const { id } = await save();
      await prisma.organizationRequest.update({ where: { id }, data: { name } });
      slugs.push((await (await approve(id)).json()).organization.slug);
    }
    expect(slugs).toEqual(["klub", "klub-2", "klub-3", "cs2-klub", "cs2-2"]);
    expect(await prisma.organization.findUnique({ where: { id: existing.id } })).toEqual(existing);
  });

  it("rejects once, with a notification and an email", async () => {
    const { id } = await save();
    expect((await reject(id)).status).toBe(200);
    const first = await saved(id);
    expect(first).toMatchObject({ status: "REJECTED", reviewNote: "Not now" });
    for (const again of [await approve(id), await reject(id)]) expect(again.status).toBe(409);
    expect(await saved(id)).toEqual(first);
    expect(await created()).toEqual({ ...nothing, notifications: 1, emails: 1 });
  });

  it("stays pending when an approval fails halfway", async () => {
    // Nothing in this name can become a web address, so approval stops.
    const { id } = await save();
    await prisma.organizationRequest.update({ where: { id }, data: { name: "★★★" } });
    const before = await saved(id);
    const response = await approve(id);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "INVALID_SLUG" });
    expect(await saved(id)).toEqual(before);
    expect(await created()).toEqual(nothing);
  });
});

describe("a review with a body that is not an object", () => {
  it.each([
    ...["null", "[]", '[{"action":"approve"}]', '"approve"', '""', "5", "0", "true", "false"],
    ...["not json", ""], // Malformed
  ])("is refused: %j", async (body) => {
    const { id } = await save();
    const before = await saved(id);
    const logs = captureLogs();
    const response = await review(post(body), { params: Promise.resolve({ id }) });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "INVALID_REQUEST_BODY" });
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await saved(id)).toEqual(before);
    expect(await created()).toEqual(nothing);
    expect(logs.lines).toEqual([]);
  });

});

describe("a review with a wrong field", () => {
  /** Refused with this error, and nothing is saved, created, sent or logged. */
  async function expectRefused(body: object, error: string) {
    const { id } = await save();
    const before = await saved(id);
    const logs = captureLogs();
    const response = await send(id, body);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error });
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await saved(id)).toEqual(before);
    expect(await created()).toEqual(nothing);
    expect(logs.lines).toEqual([]);
  }

  const notText = [5, 0, true, false, null, [], ["approve"], {}, { text: "approve" }];

  it.each(notText.map((value) => [value]))("the action %j is an invalid body", async (action) => {
    await expectRefused({ action, reviewNote: "Not now" }, "INVALID_REQUEST_BODY");
  });

  it.each(
    notText.flatMap((value) => [["approve", value] as const, ["reject", value] as const])
  )("%s with the reason %j is an invalid body", async (action, reviewNote) => {
    await expectRefused({ action, reviewNote }, "INVALID_REQUEST_BODY");
  });

  it.each([{}, { reviewNote: "Not now" }, { action: "" }, { action: "delete" }, { action: "APPROVE" }])(
    "%j is still an invalid action",
    async (body) => expectRefused(body, "INVALID_ACTION")
  );

  it.each([{}, { reviewNote: "" }, { reviewNote: "  " }])(
    "a rejection with %j still needs a reason",
    async (body) => expectRefused({ action: "reject", ...body }, "REVIEW_NOTE_REQUIRED")
  );

  it("still accepts valid text with spaces around it", async () => {
    const [first, second] = [await save(), await save("PENDING", null)];
    expect((await send(first.id, { action: " approve ", reviewNote: "" })).status).toBe(200);
    expect((await send(second.id, { action: " reject ", reviewNote: " Not now " })).status).toBe(200);
    expect(await saved(first.id)).toMatchObject({ status: "APPROVED", reviewNote: null });
    expect(await saved(second.id)).toMatchObject({ status: "REJECTED", reviewNote: "Not now" });
  });
});

describe("a review with a failure", () => {
  /** An error like Prisma's, with the private data in it. */
  const privateFailure = () =>
    Object.assign(
      new Error(`Invalid call for ${email} ${applicantId}: ${JSON.stringify(content)} Not now`),
      { code: "P2003", meta: { email, ...content } }
    );
  const failNotification = () =>
    vi.spyOn(prisma.notification, "create").mockRejectedValueOnce(privateFailure());

  /** One line for each problem, without any private data. */
  function expectSafeLog(logs: ReturnType<typeof captureLogs>, ...events: string[]) {
    expect(logs.lines).toHaveLength(events.length);
    events.forEach((event, index) => {
      expect(logs.lines[index]).toContain(event);
      expect(logs.lines[index]).toContain("P2003");
    });
    expectNoneOf(logs.text(), {
      email,
      applicantId,
      name: content.name,
      description: content.description,
      logoUrl: content.logoUrl,
      affiliation: content.affiliatedOrganization,
      website: content.website,
      reason: content.reason,
      reviewNote: "Not now",
    });
  }

  type Run = (tx: object) => Promise<unknown>;
  const realTransaction = () =>
    prisma.$transaction.bind(prisma) as unknown as (run: Run) => Promise<unknown>;

  /** Runs the real transaction, but one call inside it fails. */
  function failInTransaction(model: string, method: string) {
    const transaction = realTransaction();
    const failing = vi.fn(async () => {
      throw privateFailure();
    });
    const replace = (target: object, name: string, value: unknown): object =>
      new Proxy(target, {
        get: (from, key) => (key === name ? value : Reflect.get(from, key)),
      });
    vi.spyOn(prisma, "$transaction").mockImplementationOnce(((run: Run) =>
      transaction((tx) =>
        run(replace(tx, model, replace(Reflect.get(tx, model), method, failing)))
      )) as never);
    return failing;
  }

  it.each([
    // The update has already run. This read also brings the email address.
    ["a rejection", "its read", reject, "organizationRequest", "findUniqueOrThrow"],
    ["an approval", "its read", approve, "organizationRequest", "findUnique"],
    // Here the organization exists too, until the transaction is undone.
    ["an approval", "adding the owner", approve, "organizationMember", "create"],
  ])("%s is undone when %s fails", async (_review, _step, run, model, method) => {
    const { id } = await save();
    const before = await saved(id);
    const failing = failInTransaction(model, method);
    const logs = captureLogs();

    const response = await run(id);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "SERVER_ERROR" });
    expect(failing).toHaveBeenCalledOnce();
    expect(await saved(id)).toEqual(before);
    expect(await created()).toEqual(nothing);
    expectSafeLog(logs, "REVIEW_ORGANIZATION_REQUEST_ERROR");

    expect((await run(id)).status).toBe(200); // Trying again works.
  });

  const reads = ["findUnique", "findUniqueOrThrow", "findFirst", "findFirstOrThrow", "findMany", "count"] as const;
  type Reads = Record<(typeof reads)[number], () => Promise<unknown>>;

  it.each([
    ["a rejection", reject],
    ["an approval", approve],
  ])("%s reads nothing from the database once it is saved", async (_review, run) => {
    const { id } = await save();
    const late: string[] = [];
    const transaction = realTransaction();
    const saving = vi.spyOn(prisma, "$transaction").mockImplementationOnce((async (work: Run) => {
      const result = await transaction(work);
      for (const model of ["user", "organizationRequest", "organization", "organizationMember", "notification"] as const) {
        for (const method of reads) {
          vi.spyOn(prisma[model] as unknown as Reads, method).mockImplementation(async () => {
            late.push(`${model}.${method}`);
            throw privateFailure();
          });
        }
      }
      return result;
    }) as never);

    const response = await run(id);
    expect(saving).toHaveBeenCalledOnce();
    expect(late).toEqual([]);
    expect(response.status).toBe(200);
    vi.restoreAllMocks(); // Reading works again, for the checks below.
    expect(await prisma.notification.count({ where: { userId: applicantId } })).toBe(1);
    expect(sendMail).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ to: email }));
  });

  it.each([
    ["a rejection", reject, "REJECT", 0],
    ["an approval", approve, "APPROVE", 1],
  ])("%s succeeds when its email fails, with or without the notification", async (_review, run, event, organizations) => {
    const logs = captureLogs();
    const first = await save();
    sendMail.mockRejectedValueOnce(privateFailure());
    expect((await run(first.id)).status).toBe(200);
    expect((await saved(first.id)).status).not.toBe("PENDING");
    expect(await created()).toEqual({
      organizations,
      members: organizations,
      notifications: 1,
      emails: 1,
    });

    const second = await save();
    failNotification();
    sendMail.mockRejectedValueOnce(privateFailure());
    expect((await run(second.id)).status).toBe(200);
    expect((await saved(second.id)).status).not.toBe("PENDING");
    expect(sendMail).toHaveBeenCalledTimes(2);
    expectSafeLog(
      logs,
      `${event}_ORGANIZATION_EMAIL_ERROR`,
      `${event}_ORGANIZATION_NOTIFICATION_ERROR`,
      `${event}_ORGANIZATION_EMAIL_ERROR`
    );
  });

  it("still rejects and sends the email when the notification fails", async () => {
    const { id } = await save();
    const create = failNotification();
    const logs = captureLogs();

    const response = await reject(id);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      success: true,
      action: "reject",
      request: { id, status: "REJECTED", reviewNote: "Not now" },
    });
    expect(create).toHaveBeenCalledOnce();
    expect(await saved(id)).toMatchObject({ status: "REJECTED", reviewedById: adminId });
    expect(await created()).toEqual({ ...nothing, emails: 1 });
    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({ to: email }));
    expectSafeLog(logs, "REJECT_ORGANIZATION_NOTIFICATION_ERROR");
  });

  it("still approves and sends the email when the notification fails", async () => {
    const { id } = await save();
    const create = failNotification();
    const logs = captureLogs();

    const response = await approve(id);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      success: true,
      action: "approve",
      organization: { name: content.name, slug: "private-club" },
      request: { id, status: "APPROVED" },
    });
    expect(create).toHaveBeenCalledOnce();
    expect(await saved(id)).toMatchObject({ status: "APPROVED", reviewedById: adminId });
    expect(await prisma.organization.findMany({ include: { members: true } })).toMatchObject([
      { name: content.name, members: [{ userId: applicantId, role: "OWNER" }] },
    ]);
    expect(await created()).toEqual({ organizations: 1, members: 1, notifications: 0, emails: 1 });
    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({ to: email }));
    expectSafeLog(logs, "APPROVE_ORGANIZATION_NOTIFICATION_ERROR");
  });
});

describe("two reviews at the same moment", () => {
  const rounds = Array.from({ length: 10 }, (_, round) => round);

  /** Exactly one review counts, and everything saved agrees with it. */
  async function expectOneOutcome(id: string, responses: Response[]) {
    expect(responses.map(({ status }) => status).sort()).toEqual([200, 409]);
    const won = await responses.find(({ status }) => status === 200)!.json();
    const lost = await responses.find(({ status }) => status === 409)!.json();
    expect(lost).toEqual({ error: "REQUEST_ALREADY_REVIEWED" });

    const application = await saved(id);
    const approved = won.action === "approve";
    expect(application.status).toBe(approved ? "APPROVED" : "REJECTED");
    expect(application.reviewNote).toBe(approved ? null : "Not now");
    expect(application.reviewedAt!.toISOString()).toBe(won.request.reviewedAt);
    expect(await created()).toEqual({
      organizations: approved ? 1 : 0,
      members: approved ? 1 : 0,
      notifications: 1,
      emails: 1,
    });
  }

  it.each(rounds)("approve and reject give one result (%i)", async (round) => {
    const { id } = await save();
    const both = round % 2 ? [approve(id), reject(id)] : [reject(id), approve(id)];
    await expectOneOutcome(id, await Promise.all(both));
  });

  it.each(rounds)("approving twice creates one organization (%i)", async () => {
    const { id } = await save();
    await expectOneOutcome(id, await Promise.all([approve(id), approve(id)]));
  });

  it("a rejection saved during an approval is not overwritten", async () => {
    const { id } = await save();
    // The approval has already seen PENDING when the rejection is saved.
    const transaction = prisma.$transaction.bind(prisma) as (run: unknown) => Promise<unknown>;
    vi.spyOn(prisma, "$transaction").mockImplementationOnce((async (run: unknown) => {
      expect((await reject(id)).status).toBe(200);
      return transaction(run);
    }) as never);
    const response = await approve(id);
    expect(response.status).toBe(409);
    expect(await saved(id)).toMatchObject({ status: "REJECTED", reviewNote: "Not now" });
    expect(await prisma.organization.count()).toBe(0);
  });

  it("an account deleted during an approval leaves no organization", async () => {
    const { id } = await save();
    const transaction = prisma.$transaction.bind(prisma) as (run: unknown) => Promise<unknown>;
    vi.spyOn(prisma, "$transaction").mockImplementationOnce((async (run: unknown) => {
      await deleteApplicant();
      return transaction(run);
    }) as never);
    const response = await approve(id);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "APPLICANT_NOT_FOUND" });
    expect(await saved(id)).toMatchObject({ status: "PENDING", userId: null, reviewedAt: null });
    expect(await created()).toEqual(nothing);
  });
});

describe("one pending application per account", () => {
  const form = () => {
    const data = new FormData();
    for (const [key, value] of Object.entries({
      name: "Second Club",
      type: "COMMUNITY",
      locale: "EN",
      country: "Uzbekistan",
    })) data.set(key, value);
    return new Request("http://localhost:3000/api/organizations", { method: "POST", body: data });
  };

  beforeEach(async () =>
    cookieJar.set("token", await signToken({ userId: applicantId, role: "USER" }))
  );

  it("refuses a second one, also when both arrive together", async () => {
    captureLogs();
    const both = await Promise.all([apply(form()), apply(form())]);
    expect(both.map(({ status }) => status).sort()).toEqual([201, 409]);
    const third = await apply(form());
    expect(third.status).toBe(409);
    expect(await third.json()).toEqual({ error: "PENDING_REQUEST_EXISTS" });
    expect(await prisma.organizationRequest.count()).toBe(1);
    await expect(save()).rejects.toMatchObject({ code: "P2002" }); // The database itself.
  });

  it("allows a new one after a review", async () => {
    await save("REJECTED");
    expect((await apply(form())).status).toBe(201);
  });

  it("does not limit applications whose accounts are gone", async () => {
    await save();
    await deleteApplicant();
    const other = await createUser({ email: "other@zonter.test" });
    await save("PENDING", other.id);
    await prisma.user.delete({ where: { id: other.id } });
    expect(await prisma.organizationRequest.count({ where: { userId: null, status: "PENDING" } })).toBe(2);
  });
});
