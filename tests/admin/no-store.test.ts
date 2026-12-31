import { Prisma } from "@prisma/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/admin/organization-requests/[id]/route";
import { GET as listApplications } from "@/app/api/admin/organization-requests/route";
import { PATCH as PATCH_ORGANIZATION } from "@/app/api/admin/organizations/[slug]/route";
import { GET as listOrganizations } from "@/app/api/admin/organizations/route";
import { GET as readSupport, PATCH } from "@/app/api/admin/support-requests/[id]/route";
import { GET as listSupport } from "@/app/api/admin/support-requests/route";
import { signToken } from "@/lib/jwt";
import { prisma } from "@/lib/prisma";
import { cookieJar } from "../support/doubles";
import { createUser, post } from "../support/helpers";
import { captureLogs } from "../support/logs";

const url = "http://localhost:3000/api/test";
const context = (id: string) => ({ params: Promise.resolve({ id }) });
const read = (id: string) => readSupport(new Request(url), context(id));
const close = (id: string, status = "CLOSED") =>
  PATCH(new Request(url, { method: "PATCH", body: JSON.stringify({ status }) }), context(id));

const review = (body: unknown, id = applicationId) => POST(post(body), context(id));
const approve = () => review({ action: "approve" });
const reject = () => review({ action: "reject", reviewNote: "Not now" });

const changeRaw = (body: string, slug = "club") =>
  PATCH_ORGANIZATION(new Request(url, { method: "PATCH", body }), {
    params: Promise.resolve({ slug }),
  });
const change = (status: string, expectedStatus = "ACTIVE", reason = "Reason") =>
  changeRaw(JSON.stringify({ status, expectedStatus, reason }));

const endpoints: [string, (id: string) => Promise<Response>][] = [
  ["GET organization-requests", listApplications],
  ["GET organizations", listOrganizations],
  ["GET support-requests", listSupport],
  ["GET support-requests/[id]", read],
  ["PATCH support-requests/[id]", close],
  ["POST organization-requests/[id], approval", approve],
  ["POST organization-requests/[id], rejection", reject],
  ["PATCH organizations/[slug]", () => change("SUSPENDED")],
];

let adminId: string;
let userId: string;
let requestId: string;
let applicationId: string;

beforeEach(async () => {
  await prisma.organization.deleteMany(); // Other files may leave some.
  adminId = (await createUser({ email: "admin@zonter.test", role: "SUPER_ADMIN" })).id;
  userId = (await createUser()).id;
  requestId = (
    await prisma.supportRequest.create({
      data: { userId, subject: "Subject", message: "Message text" },
    })
  ).id;
  applicationId = (
    await prisma.organizationRequest.create({
      data: { userId, name: "Other club", type: "COMMUNITY" },
    })
  ).id;
  await prisma.organization.create({ data: { name: "Club", slug: "club", type: "COMMUNITY" } });
  cookieJar.set("token", await signToken({ userId: adminId, role: "SUPER_ADMIN" }));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await prisma.organization.deleteMany();
});

async function expectAnswer(response: Response, status: number, error?: string) {
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject(error ? { error } : { success: true });
  expect(response.headers.get("cache-control")).toBe("private, no-store");
}

it.each(endpoints)("%s: a successful answer is not stored", async (_name, call) => {
  await expectAnswer(await call(requestId), 200);
});

it.each(endpoints)("%s: a refusal is not stored", async (_name, call) => {
  cookieJar.values.clear();
  await expectAnswer(await call(requestId), 401, "UNAUTHORIZED");
  cookieJar.set("token", "not-a-token");
  await expectAnswer(await call(requestId), 401, "INVALID_TOKEN");
  cookieJar.set("token", await signToken({ userId, role: "USER" }));
  await expectAnswer(await call(requestId), 403, "FORBIDDEN");
});

it.each(endpoints)("%s: a server error is not stored", async (_name, call) => {
  captureLogs();
  const failure = new Error("Database failure");

  // While checking the administrator.
  const account = vi.spyOn(prisma.user, "findUnique").mockRejectedValue(failure);
  await expectAnswer(await call(requestId), 503, "SERVICE_UNAVAILABLE");
  account.mockRestore();

  // After the check.
  vi.spyOn(prisma.organizationRequest, "findMany").mockRejectedValue(failure);
  vi.spyOn(prisma.organization, "findMany").mockRejectedValue(failure);
  vi.spyOn(prisma.supportRequest, "findMany").mockRejectedValue(failure);
  vi.spyOn(prisma.supportRequest, "findUnique").mockRejectedValue(failure);
  vi.spyOn(prisma, "$transaction").mockRejectedValue(failure);
  await expectAnswer(await call(requestId), 500, "SERVER_ERROR");
});

it("support request errors are not stored", async () => {
  await expectAnswer(await read("missing"), 404, "REQUEST_NOT_FOUND");
  await expectAnswer(await close("missing"), 404, "REQUEST_NOT_FOUND");
  await expectAnswer(await close(requestId, "OPEN"), 400, "INVALID_REQUEST");
  await expectAnswer(await close(requestId), 200);
  await expectAnswer(await close(requestId), 409, "REQUEST_ALREADY_CLOSED");
});

it.each<[string, number, () => Promise<Response>]>([
  ["REQUEST_NOT_FOUND", 404, () => review({ action: "approve" }, "")],
  ["REQUEST_NOT_FOUND", 404, () => review({ action: "approve" }, "missing")],
  ["INVALID_REQUEST_BODY", 400, () => review("not json")],
  ["INVALID_ACTION", 400, () => review({ action: "delete" })],
  ["REVIEW_NOTE_REQUIRED", 400, () => review({ action: "reject", reviewNote: " " })],
])("a review refused with %s (%i) is not stored", async (error, status, call) => {
  await expectAnswer(await call(), status, error);
});

it("a second review is not stored", async () => {
  await expectAnswer(await reject(), 200);
  await expectAnswer(await approve(), 409, "REQUEST_ALREADY_REVIEWED");
});

it("an approval without an applicant or a usable name is not stored", async () => {
  const update = (data: { name?: string; userId?: null }) =>
    prisma.organizationRequest.update({ where: { id: applicationId }, data });
  captureLogs();
  await update({ name: "★★★" });
  await expectAnswer(await approve(), 400, "INVALID_SLUG");
  await update({ userId: null });
  await expectAnswer(await approve(), 409, "APPLICANT_NOT_FOUND");
});

it.each([
  ["REQUEST_NOT_FOUND", 404, new Error("REQUEST_NOT_FOUND")],
  ["REQUEST_ALREADY_REVIEWED", 409, new Error("REQUEST_ALREADY_REVIEWED")],
  [
    "ORGANIZATION_ALREADY_EXISTS",
    409,
    new Prisma.PrismaClientKnownRequestError("Duplicate", { code: "P2002", clientVersion: "test" }),
  ],
])("a review that fails while saving with %s is not stored", async (error, status, failure) => {
  captureLogs();
  vi.spyOn(prisma, "$transaction").mockRejectedValueOnce(failure);
  await expectAnswer(await approve(), status, error);
});

it.each<[string, number, () => Promise<Response>]>([
  ["ORGANIZATION_NOT_FOUND", 404, () => changeRaw("{}", "missing")],
  ["INVALID_REQUEST_BODY", 400, () => changeRaw("not json")],
  ["INVALID_REQUEST_BODY", 400, () => change("SUSPENDED", "UNKNOWN")],
  ["INVALID_STATUS", 400, () => change("DELETED")],
  ["STATUS_CHANGED_CONCURRENTLY", 409, () => change("ACTIVE", "SUSPENDED")],
  ["STATUS_ALREADY_SET", 400, () => change("ACTIVE")],
  ["REASON_REQUIRED", 400, () => change("SUSPENDED", "ACTIVE", " ")],
])("a status change refused with %s (%i) is not stored", async (error, status, call) => {
  await expectAnswer(await call(), status, error);
});

it("a status change that is not allowed is not stored", async () => {
  await expectAnswer(await change("ARCHIVED"), 200);
  await expectAnswer(await change("SUSPENDED", "ARCHIVED"), 400, "INVALID_STATUS_TRANSITION");
});

it("a status change that comes second is not stored", async () => {
  // The transaction finds another status than the check just before it.
  vi.spyOn(prisma, "$transaction").mockResolvedValueOnce(null);
  await expectAnswer(await change("SUSPENDED"), 409, "STATUS_CHANGED_CONCURRENTLY");
});
