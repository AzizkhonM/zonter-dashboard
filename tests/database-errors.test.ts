import { readFileSync } from "node:fs";
import { DeleteObjectCommand } from "@aws-sdk/client-s3";
import { Prisma, PrismaClient } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, inject, it, vi } from "vitest";
import { GET as listApplications } from "@/app/api/admin/organization-requests/route";
import { POST as reviewApplication } from "@/app/api/admin/organization-requests/[id]/route";
import { GET as listOrganizations } from "@/app/api/admin/organizations/route";
import {
  GET as readOrganization,
  PATCH as changeOrganization,
} from "@/app/api/admin/organizations/[slug]/route";
import { GET as listSupport } from "@/app/api/admin/support-requests/route";
import { GET as readSupport, PATCH as closeSupport } from "@/app/api/admin/support-requests/[id]/route";
import { GET as me } from "@/app/api/auth/me/route";
import { GET as readProfile } from "@/app/api/auth/profile/route";
import { POST as apply } from "@/app/api/organizations/route";
import { PATCH as changePassword } from "@/app/api/profile/password/route";
import { PATCH as changeProfile } from "@/app/api/profile/route";
import { POST as sendSupport } from "@/app/api/support/route";
import { isDatabaseUnavailable, unexpectedError } from "@/lib/database-error";
import { signToken } from "@/lib/jwt";
import { prisma } from "@/lib/prisma";
import { r2 } from "@/lib/r2";
import { afterDouble, cookieJar, sendMail } from "./support/doubles";
import { createUser, PASSWORD, post } from "./support/helpers";
import { captureLogs, expectNoneOf } from "./support/logs";

vi.mock("next-intl/server", () => ({ getTranslations: async () => (key: string) => key }));

const secret = "postgresql://private-user:private-password@private-host";
const known = (code: string) =>
  new Prisma.PrismaClientKnownRequestError(secret, { code, clientVersion: "test" });

/** The format that Prisma 6.19.3 uses for a PostgreSQL error without a code of its own. */
const unknown = (code: string, message = "message") =>
  new Prisma.PrismaClientUnknownRequestError(
    `${secret}\nError occurred during query execution:\nConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(PostgresError { code: "${code}", message: ${JSON.stringify(message)}, severity: "FATAL", detail: None, column: None, hint: None }), transient: false })`,
    { clientVersion: "test" }
  );

/** Recorded from Prisma 6.19.3 while a real PostgreSQL 18 was being stopped. */
const recordedShutdown = new Prisma.PrismaClientUnknownRequestError(
  `
Invalid \`prisma.supportRequest.findMany()\` invocation:


Error occurred during query execution:
ConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(PostgresError { code: "57P01", message: "terminating connection due to administrator command", severity: "FATAL", detail: None, column: None, hint: None }), transient: false })`,
  { clientVersion: "6.19.3" }
);

/** The error that Prisma really throws when it uses this address. */
async function failureAt(datasourceUrl: string): Promise<unknown> {
  const client = new PrismaClient({ datasourceUrl });
  try {
    return await client.user.findFirst();
  } catch (error) {
    return error;
  } finally {
    await client.$disconnect();
  }
}
// Nothing listens on port 1.
const refused = await failureAt("postgresql://a:b@127.0.0.1:1/c");
const wrongPassword = await failureAt(
  Object.assign(new URL(inject("testDatabase").url), { password: "wrong" }).href
);
// Recorded in a folder without .env. Never remove DATABASE_URL here to get the real
// error: Prisma could then read the project's .env and use the database named there.
const missingUrl = new Prisma.PrismaClientInitializationError(
  '\nInvalid `prisma.user.findFirst()` invocation:\n\n\nerror: Environment variable not found: DATABASE_URL.\n  -->  schema.prisma:12\n   | \n11 |   provider = "postgresql"\n12 |   url      = env("DATABASE_URL")\n   | \n\nValidation Error Count: 1',
  "6.19.3"
);

const outages: [string, unknown][] = [
  ["a refused connection", refused],
  ["a wrong password", wrongPassword],
  ["a missing DATABASE_URL", missingUrl],
  ...["P1001", "P1002", "P1008", "P1017", "P2024", "P2037"].map((code): [string, unknown] => [
    code,
    known(code),
  ]),
  ["57P01, recorded from a real shutdown", recordedShutdown],
  // Simulated: only the code and the text differ from the recorded error.
  ["57P02", unknown("57P02", "terminating connection because of crash of another server process")],
  ["57P03", unknown("57P03", "the database system is starting up")],
];
const others: [string, unknown][] = [
  ["an ordinary error", new Error(secret)],
  ["a storage or network error", Object.assign(new Error(secret), { code: "ECONNREFUSED" })],
  ["an error that only looks like Prisma's", Object.assign(new Error(secret), { code: "P1001" })],
  ["invalid arguments", new Prisma.PrismaClientValidationError(secret, { clientVersion: "test" })],
  [
    "an unknown database error",
    new Prisma.PrismaClientUnknownRequestError(secret, { clientVersion: "test" }),
  ],
  // A cancelled query, a full disk, a failed check.
  ...["57014", "53100", "23514"].map((code): [string, unknown] => [code, unknown(code)]),
  ["a shutdown code outside of a PostgreSQL error", unknown("23514", "57P01")],
  ["submitted text that looks like a shutdown", unknown("23514", 'PostgresError { code: "57P01"')],
  // Missing table, missing column, missing record, transaction, deadlock.
  ...["P2021", "P2022", "P2025", "P2028", "P2034"].map((code): [string, unknown] => [
    code,
    known(code),
  ]),
];

let userId: string;
let supportId: string;
let applicationId: string;
let token: string;
const slug = "club";

const json = (method: string, body?: object) =>
  new Request("http://localhost:3000/api", { method, ...(body && { body: JSON.stringify(body) }) });
const byId = (id: string) => ({ params: Promise.resolve({ id }) });
const bySlug = { params: Promise.resolve({ slug }) };

const png = () => new File(["\x89PNG\r\n\x1a\n" + "x".repeat(50)].map((text) => Buffer.from(text, "latin1")), "a.png", { type: "image/png" });
function application(logo?: File) {
  const body = new FormData();
  for (const [key, value] of Object.entries({ name: "New Club", type: "COMMUNITY", locale: "EN", country: "UZ" }))
    body.set(key, value);
  if (logo) body.set("logo", logo);
  return apply(new Request("http://localhost:3000/api", { method: "POST", body }));
}
const support = () => sendSupport(post({ subject: "Subject", message: "A long message" }));
const password = () =>
  changePassword(post({ currentPassword: PASSWORD, newPassword: "new-password-1", confirmPassword: "new-password-1" }));
const review = (action: string) =>
  reviewApplication(json("POST", { action, reviewNote: "Reason" }), byId(applicationId));
const suspend = () =>
  changeOrganization(json("PATCH", { status: "SUSPENDED", expectedStatus: "ACTIVE", reason: "Reason" }), bySlug);
const close = () => closeSupport(json("PATCH", { status: "CLOSED" }), byId(supportId));

type Role = "USER" | "SUPER_ADMIN";
const handlers: [string, Role, () => Promise<Response>][] = [
  ["GET /api/auth/me", "USER", () => me()],
  ["GET /api/auth/profile", "USER", () => readProfile()],
  ["PATCH /api/profile", "USER", () => changeProfile(post({ name: "New Name" }))],
  ["PATCH /api/profile/password", "USER", password],
  ["POST /api/support", "USER", support],
  ["POST /api/organizations", "USER", () => application()],
  ["GET /api/admin/organization-requests", "SUPER_ADMIN", () => listApplications()],
  ["POST /api/admin/organization-requests/[id]", "SUPER_ADMIN", () => review("approve")],
  ["GET /api/admin/organizations", "SUPER_ADMIN", () => listOrganizations()],
  ["GET /api/admin/organizations/[slug]", "SUPER_ADMIN", () => readOrganization(json("GET"), bySlug)],
  ["PATCH /api/admin/organizations/[slug]", "SUPER_ADMIN", suspend],
  ["GET /api/admin/support-requests", "SUPER_ADMIN", () => listSupport()],
  ["GET /api/admin/support-requests/[id]", "SUPER_ADMIN", () => readSupport(json("GET"), byId(supportId))],
  ["PATCH /api/admin/support-requests/[id]", "SUPER_ADMIN", close],
];

async function signInAs(role: Role) {
  const id =
    role === "USER" ? userId : (await createUser({ email: "admin@zonter.test", role })).id;
  token = await signToken({ userId: id, role });
  cookieJar.set("token", token);
}

/** The account check succeeds, and every query after it fails. */
function failAfterTheCheck(error: unknown) {
  const check = prisma.user.findUnique;
  vi.spyOn(prisma.user, "findUnique").mockRejectedValue(error).mockImplementationOnce(check as never);
  vi.spyOn(prisma.user, "update").mockRejectedValue(error);
  for (const model of [prisma.organization, prisma.organizationRequest, prisma.supportRequest]) {
    const queries = model as unknown as Record<"findUnique" | "findFirst" | "findMany" | "create", () => Promise<unknown>>;
    for (const method of ["findUnique", "findFirst", "findMany", "create"] as const)
      vi.spyOn(queries, method).mockRejectedValue(error);
  }
  vi.spyOn(prisma, "$transaction").mockRejectedValue(error);
}

/** The change is saved, but the connection breaks before the answer arrives. */
function loseTheAnswer(model: "user" | "supportRequest" | "organizationRequest", method: "update" | "create") {
  const target = prisma[model] as unknown as Record<string, (args: unknown) => Promise<unknown>>;
  const save = target[method];
  return vi.spyOn(target, method).mockImplementation(async (args) => {
    await save(args);
    throw known("P1017");
  });
}
function loseTheCommit() {
  const run = prisma.$transaction.bind(prisma) as (work: unknown) => Promise<unknown>;
  return vi.spyOn(prisma, "$transaction").mockImplementation((async (work: unknown) => {
    await run(work);
    throw known("P1017");
  }) as never);
}

async function expectUnavailable(response: Response) {
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ error: "SERVICE_UNAVAILABLE" });
  // The session is not touched.
  expect(response.headers.getSetCookie()).toEqual([]);
  expect(cookieJar.get("token")?.value).toBe(token);
}

beforeEach(async () => {
  await prisma.organization.deleteMany();
  userId = (await createUser()).id;
  const other = (await createUser({ email: "other@zonter.test" })).id;
  supportId = (
    await prisma.supportRequest.create({ data: { userId: other, subject: "Old", message: "Old message" } })
  ).id;
  applicationId = (
    await prisma.organizationRequest.create({ data: { userId: other, name: "Old Club", type: "COMMUNITY" } })
  ).id;
  await prisma.organization.create({ data: { name: "Club", slug, type: "COMMUNITY" } });
  vi.spyOn(r2, "send").mockResolvedValue({} as never);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await prisma.organization.deleteMany();
});

describe("the error types", () => {
  it.each(outages)("%s means that the database is unavailable", (_name, error) => {
    expect(isDatabaseUnavailable(error)).toBe(true);
    expect(unexpectedError(error)).toEqual({ error: "SERVICE_UNAVAILABLE", status: 503 });
  });

  it.each([...others, ["P2002", known("P2002")], ["P2003", known("P2003")], ["nothing", undefined]])(
    "%s does not",
    (_name, error) => {
      expect(isDatabaseUnavailable(error)).toBe(false);
      expect(unexpectedError(error)).toEqual({ error: "SERVER_ERROR", status: 500 });
    }
  );

  // The type alone has to be enough, because Prisma gives no code here.
  it.each([
    ["a refused connection", refused, "Can't reach database server"],
    ["a wrong password", wrongPassword, "Authentication failed"],
    ["a missing DATABASE_URL", missingUrl, "Environment variable not found: DATABASE_URL"],
  ])("%s is an initialization error without a code", (_name, error, text) => {
    expect(error).toBeInstanceOf(Prisma.PrismaClientInitializationError);
    const failure = error as Prisma.PrismaClientInitializationError & { code?: string };
    expect(failure.message).toContain(text);
    expect([failure.code, failure.errorCode]).toEqual([undefined, undefined]);
    expect(unexpectedError(failure)).toEqual({ error: "SERVICE_UNAVAILABLE", status: 503 });
  });
});

describe.each(handlers)("%s, after the account check", (name, role, call) => {
  beforeEach(() => signInAs(role));

  it("answers 503 when the database becomes unavailable, and works again later", async () => {
    for (const [, error] of outages) {
      failAfterTheCheck(error);
      const logs = captureLogs();
      const response = await call();
      await expectUnavailable(response);
      expect(response.headers.get("cache-control")).toBe(
        name.includes("/admin/") ? "private, no-store" : null
      );
      expectNoneOf(logs.text(), { secret });
      vi.restoreAllMocks();
    }
    expect(afterDouble).not.toHaveBeenCalled();
    expect(sendMail).not.toHaveBeenCalled();

    vi.spyOn(r2, "send").mockResolvedValue({} as never);
    captureLogs();
    expect((await call()).ok).toBe(true);
  });

  it("answers 500 to every other error", async () => {
    for (const [kind, error] of others) {
      failAfterTheCheck(error);
      const logs = captureLogs();
      const response = await call();
      expect(response.status, kind).toBe(500);
      expect(await response.json(), kind).toEqual(
        name.endsWith("/me")
          ? { user: null, step: "server_error" }
          : { ...(name.endsWith("auth/profile") && { user: null }), error: "SERVER_ERROR" }
      );
      expectNoneOf(logs.text(), { secret });
      vi.restoreAllMocks();
    }
  });
});

it("/api/auth/me gives the same answer as during the account check", async () => {
  await signInAs("USER");
  captureLogs();
  failAfterTheCheck(refused);
  const later = await (await me()).json();
  vi.mocked(prisma.user.findUnique).mockReset().mockRejectedValue(refused);
  expect(await (await me()).json()).toEqual(later);
  expect(later).toEqual({ user: null, step: "service_unavailable", error: "SERVICE_UNAVAILABLE" });
});

describe("answers to constraint errors stay the same", () => {
  it.each([
    ["P2002", 409, "PENDING_REQUEST_EXISTS"],
    ["P2003", 404, "USER_NOT_FOUND"],
  ])("%s for a new application", async (code, status, error) => {
    await signInAs("USER");
    captureLogs();
    vi.spyOn(prisma.organizationRequest, "create").mockRejectedValue(known(code));
    const response = await application();
    expect([response.status, await response.json()]).toEqual([status, { error }]);
  });

  it.each([
    ["P2002", 409, "ORGANIZATION_ALREADY_EXISTS"],
    ["P2003", 500, "SERVER_ERROR"],
  ])("%s for an approval", async (code, status, error) => {
    await signInAs("SUPER_ADMIN");
    captureLogs();
    vi.spyOn(prisma, "$transaction").mockRejectedValue(known(code));
    const response = await review("approve");
    expect([response.status, await response.json()]).toEqual([status, { error }]);
  });
});

describe("file storage", () => {
  beforeEach(() => signInAs("USER"));
  const deletions = () =>
    vi.mocked(r2.send).mock.calls.filter(([command]) => (command as unknown) instanceof DeleteObjectCommand);

  it("a failed upload is still a 500", async () => {
    captureLogs();
    vi.mocked(r2.send).mockRejectedValue(Object.assign(new Error(secret), { code: "ECONNREFUSED" }) as never);
    const response = await application(png());
    expect([response.status, await response.json()]).toEqual([500, { error: "SERVER_ERROR" }]);
  });

  it("the logo is removed if the application was certainly not saved", async () => {
    captureLogs();
    vi.spyOn(prisma.organizationRequest, "create").mockRejectedValue(new Error(secret));
    expect((await application(png())).status).toBe(500);
    expect(deletions()).toHaveLength(1);
  });

  it("the logo stays if the application may have been saved", async () => {
    captureLogs();
    loseTheAnswer("organizationRequest", "create");
    await expectUnavailable(await application(png()));
    const saved = await prisma.organizationRequest.findFirstOrThrow({ where: { userId } });
    expect(saved.logoUrl).toBeTruthy();
    expect(deletions()).toEqual([]);
  });
});

describe("a change that was saved although the answer was lost", () => {
  const organization = () => prisma.organization.findUniqueOrThrow({ where: { slug } });
  type Break = () => { mock: { calls: unknown[] }; mockRestore(): void };
  // The last value is the answer when the person sends the same change again.
  const changes: [string, Role, Break, () => Promise<Response>, () => Promise<boolean>, number, string?][] = [
    [
      "the name",
      "USER",
      () => loseTheAnswer("user", "update"),
      () => changeProfile(post({ name: "New Name" })),
      async () => (await prisma.user.findFirst({ where: { id: userId } }))?.name === "New Name",
      200,
    ],
    [
      "the password",
      "USER",
      () => loseTheAnswer("user", "update"),
      password,
      async () => (await prisma.user.count({ where: { id: userId, updatedAt: { gt: started } } })) === 1,
      400,
      "INVALID_CURRENT_PASSWORD",
    ],
    [
      "an application",
      "USER",
      () => loseTheAnswer("organizationRequest", "create"),
      () => application(),
      async () => (await prisma.organizationRequest.count({ where: { userId } })) === 1,
      409,
      "PENDING_REQUEST_EXISTS",
    ],
    [
      "an approval",
      "SUPER_ADMIN",
      loseTheCommit,
      () => review("approve"),
      async () => (await prisma.organization.count({ where: { name: "Old Club" } })) === 1,
      409,
      "REQUEST_ALREADY_REVIEWED",
    ],
    [
      "a rejection",
      "SUPER_ADMIN",
      loseTheCommit,
      () => review("reject"),
      async () => (await prisma.organizationRequest.count({ where: { status: "REJECTED" } })) === 1,
      409,
      "REQUEST_ALREADY_REVIEWED",
    ],
    [
      "an organization status",
      "SUPER_ADMIN",
      loseTheCommit,
      suspend,
      async () => (await organization()).status === "SUSPENDED",
      409,
      "STATUS_CHANGED_CONCURRENTLY",
    ],
    [
      "a closed support request",
      "SUPER_ADMIN",
      loseTheCommit,
      close,
      async () => (await prisma.supportRequest.count({ where: { status: "CLOSED" } })) === 1,
      409,
      "REQUEST_ALREADY_CLOSED",
    ],
  ];
  let started: Date;

  it.each(changes)("%s: 503, one attempt, and a safe second try", async (_what, role, lose, change, isSaved, status, error) => {
    await signInAs(role);
    captureLogs();
    started = new Date();
    const attempts = lose();
    await expectUnavailable(await change());
    expect(attempts.mock.calls).toHaveLength(1);
    expect(await isSaved()).toBe(true);
    // Nobody is told about something that is not certain.
    expect(afterDouble).not.toHaveBeenCalled();
    expect(sendMail).not.toHaveBeenCalled();

    attempts.mockRestore();
    const again = await change();
    expect(again.status).toBe(status);
    if (error) expect(await again.json()).toEqual({ error });
    expect(await isSaved()).toBe(true);
  });

  it("a support request is saved once, and the text warns about a duplicate", async () => {
    await signInAs("USER");
    captureLogs();
    const attempts = loseTheAnswer("supportRequest", "create");
    await expectUnavailable(await support());
    expect(attempts).toHaveBeenCalledOnce();
    expect(await prisma.supportRequest.count({ where: { userId } })).toBe(1);
    expect(afterDouble).not.toHaveBeenCalled();
    const { default: en } = await import("@/messages/en.json");
    expect(en.Dashboard.help.support.errors.SERVICE_UNAVAILABLE).toContain("may already have been sent");
  });
});

describe.each(["dashboard/page.tsx", "dashboard/organizations/page.tsx"])("%s", (file) => {
  const path = `app/[locale]/(dashboard)/${file}`;
  const open = async () => {
    const { default: page } = await import(/* @vite-ignore */ `../${path}`);
    return page({ params: Promise.resolve({ locale: "en" }) });
  };
  beforeEach(() => signInAs("USER"));

  it.each([...outages, ...others])("shows the error page after %s", async (_name, error) => {
    const query = vi.spyOn(prisma.organizationMember, "findMany").mockRejectedValue(error);
    const logs = captureLogs();
    // An error, not a redirect or a page: Next.js shows app/[locale]/error.tsx.
    const failure = await open().catch((thrown: unknown) => thrown);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe(unexpectedError(error).error);
    expectNoneOf(logs.text() + (failure as Error).stack, { secret });

    query.mockRestore();
    expect(cookieJar.get("token")?.value).toBe(token);
    expect(await open()).toBeTruthy();
  });

  it("never blames the session", () => {
    expect(readFileSync(path, "utf8")).not.toMatch(/invalid token/i);
  });
});
