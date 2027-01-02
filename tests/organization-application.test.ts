import { DeleteObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/organizations/route";
import { signToken } from "@/lib/jwt";
import { prisma } from "@/lib/prisma";
import { r2 } from "@/lib/r2";
import { afterDouble, cookieJar } from "./support/doubles";
import { createUser } from "./support/helpers";
import { captureLogs, expectNoneOf } from "./support/logs";

const email = "applicant@zonter.test";
const url = "http://localhost:3000/api/organizations";
const starts = {
  "image/png": "\x89PNG\r\n\x1a\n",
  "image/jpeg": "\xff\xd8\xff\xe0",
  "image/webp": "RIFF\x24\x00\x00\x00WEBPVP8 ",
};
const LIMIT = 5 * 1024 * 1024;

let userId: string;
let storage: ReturnType<typeof mockStorage>;

/** Stands in for the file storage. */
function mockStorage() {
  const files = new Map<string, { body: Buffer; type: string }>();
  const uploads: string[] = [];
  vi.spyOn(r2, "send").mockImplementation((async (command: unknown) => {
    if (command instanceof PutObjectCommand) {
      const { Key, Body, ContentType } = command.input;
      files.set(Key!, { body: Body as Buffer, type: ContentType! });
      uploads.push(Key!);
    } else if (command instanceof DeleteObjectCommand) {
      files.delete(command.input.Key!);
    }
    return {};
  }) as never);
  return { files, uploads };
}

beforeEach(async () => {
  userId = (await createUser({ email })).id;
  cookieJar.set("token", await signToken({ userId, role: "USER" }));
  storage = mockStorage();
});
afterEach(() => vi.restoreAllMocks());

function logo(start: string, type: string, size = 64) {
  const content = Buffer.alloc(size);
  content.write(start, "latin1");
  return new File([content], "logo.png", { type });
}
const png = () => logo(starts["image/png"], "image/png");

function form(file?: File, changes: Record<string, string> = {}) {
  const data = new FormData();
  const fields = {
    name: " Private Club ",
    type: "COMMUNITY",
    locale: "EN",
    country: "UZ",
    region: "TASHKENT_CITY",
    city: "Tashkent",
    description: "Private description",
    affiliatedOrganization: "",
    website: "https://club.zonter.test",
    reason: "Private reason",
    ...changes,
  };
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  if (file) data.set("logo", file);
  return data;
}
const send = (body: BodyInit = form(), headers?: HeadersInit) =>
  POST(new Request(url, { method: "POST", body, headers }));

const applications = () => prisma.organizationRequest.findMany();

/** Refused, with no file, application or notification left behind. */
async function expectRefused(response: Response, status: number, error: string) {
  expect(response.status).toBe(status);
  expect(await response.json()).toEqual({ error });
  expect(storage.files.size).toBe(0);
  expect(await applications()).toEqual([]);
  expect(afterDouble).not.toHaveBeenCalled();
}

describe("a valid application", () => {
  it("is saved with every field and announced once", async () => {
    const response = await send();
    expect(response.status).toBe(201);
    const [application, ...others] = await applications();
    expect(others).toEqual([]);
    expect(await response.json()).toEqual({ success: true, requestId: application.id });
    expect(application).toMatchObject({
      userId,
      status: "PENDING",
      name: "Private Club",
      type: "COMMUNITY",
      locale: "EN",
      country: "UZ",
      region: "TASHKENT_CITY",
      city: "Tashkent",
      description: "Private description",
      affiliatedOrganization: null,
      website: "https://club.zonter.test",
      reason: "Private reason",
      logoUrl: null,
    });
    expect(storage.uploads).toEqual([]);
    expect(afterDouble).toHaveBeenCalledOnce();
  });

  it.each([
    ["image/png", "png"],
    ["image/jpeg", "jpg"],
    ["image/webp", "webp"],
  ] as const)("may have a %s logo", async (type, extension) => {
    const file = logo(starts[type], type);
    expect((await send(form(file))).status).toBe(201);
    const [{ logoUrl }] = await applications();
    expect(logoUrl).toMatch(new RegExp(`^organization-logo/[0-9a-f-]{36}\\.${extension}$`));
    expect([...storage.files.keys()]).toEqual([logoUrl]);
    const stored = storage.files.get(logoUrl!)!;
    expect(stored.type).toBe(type);
    expect(stored.body.equals(Buffer.from(await file.arrayBuffer()))).toBe(true);
  });

  it("may have a logo of exactly 5 MB", async () => {
    expect((await send(form(logo(starts["image/png"], "image/png", LIMIT)))).status).toBe(201);
    expect(storage.uploads).toHaveLength(1);
  });
});

describe("the applicant's account", () => {
  it.each([
    ["is deleted", () => prisma.user.delete({ where: { id: userId } }), 404, "USER_NOT_FOUND"],
    [
      "is not active",
      () => prisma.user.update({ where: { id: userId }, data: { isActive: false } }),
      403,
      "FORBIDDEN",
    ],
  ])("%s: nothing is read, uploaded or saved", async (_case, change, status, error) => {
    await change();
    const pending = vi.spyOn(prisma.organizationRequest, "findFirst");
    const request = new Request(url, { method: "POST", body: form(png()) });
    await expectRefused(await POST(request), status, error);
    expect(request.bodyUsed).toBe(false);
    expect(pending).not.toHaveBeenCalled();
    expect(storage.uploads).toEqual([]);
  });

  it.each([
    ["with a logo", png],
    ["without a logo", () => undefined],
  ])("is deleted while the application is being sent %s", async (_case, file) => {
    const create = prisma.organizationRequest.create.bind(prisma.organizationRequest);
    vi.spyOn(prisma.organizationRequest, "create").mockImplementationOnce((async (args: never) => {
      await prisma.user.delete({ where: { id: userId } });
      return create(args); // The real database refuses it.
    }) as never);
    const logs = captureLogs();
    const sent = file();
    await expectRefused(await send(form(sent)), 404, "USER_NOT_FOUND");
    expect(storage.uploads).toHaveLength(sent ? 1 : 0);
    expect(logs.lines).toHaveLength(1);
    expect(logs.text()).toContain("P2003");
    expectNoneOf(logs.text(), { email, userId, private: "Private" });
  });

  it.each([
    ["no cookie", undefined, "UNAUTHORIZED"],
    ["a bad cookie", "broken", "INVALID_TOKEN"],
  ])("is not known with %s", async (_case, token, error) => {
    cookieJar.values.clear();
    if (token) cookieJar.set("token", token);
    await expectRefused(await send(form(png())), 401, error);
    expect(storage.uploads).toEqual([]);
  });
});

describe("a logo that is refused before the upload", () => {
  const types = Object.keys(starts) as (keyof typeof starts)[];
  const mismatches = types.flatMap((declared) =>
    types.filter((actual) => actual !== declared).map((actual) => [declared, actual] as const)
  );

  it.each(mismatches)("says %s but is %s", async (declared, actual) => {
    await expectRefused(await send(form(logo(starts[actual], declared))), 400, "INVALID_LOGO_TYPE");
    expect(storage.uploads).toEqual([]);
  });

  it.each([
    ["a web page", "<!DOCTYPE html><script>"],
    ["an SVG", "<svg xmlns="],
    ["a GIF", "GIF89a"],
    ["a program", "MZ\x90"],
    ["a RIFF file that is not WebP", "RIFF\x24\x00\x00\x00WAVEfmt "],
    ["zeros", ""],
  ])("is %s with the type of an image", async (_case, start) => {
    for (const type of types) {
      await expectRefused(await send(form(logo(start, type))), 400, "INVALID_LOGO_TYPE");
    }
    expect(storage.uploads).toEqual([]);
  });

  it("is shorter than the signature", async () => {
    await expectRefused(await send(form(logo("\x89PNG", "image/png", 4))), 400, "INVALID_LOGO_TYPE");
    expect(storage.uploads).toEqual([]);
  });

  it.each(["image/gif", "image/svg+xml", "text/html", ""])("has the type %j", async (type) => {
    await expectRefused(await send(form(logo(starts["image/png"], type))), 400, "INVALID_LOGO_TYPE");
    expect(storage.uploads).toEqual([]);
  });

  it("is one byte too large", async () => {
    const file = logo(starts["image/png"], "image/png", LIMIT + 1);
    await expectRefused(await send(form(file)), 400, "LOGO_TOO_LARGE");
    expect(storage.uploads).toEqual([]);
  });
});

describe("a form", () => {
  it.each([
    ["JSON", "{}", "application/json"],
    ["plain text", "name=x", "text/plain"],
    ["multipart without a boundary", "x", "multipart/form-data"],
    ["cut off multipart", '--b\r\nContent-Disposition: form-data; name="name"\r\n\r\nClub', "multipart/form-data; boundary=b"],
    ["empty multipart", "", "multipart/form-data; boundary=b"],
  ])("that is %s is an invalid request", async (_case, body, type) => {
    const logs = captureLogs();
    await expectRefused(await send(body, { "Content-Type": type }), 400, "INVALID_REQUEST_BODY");
    expect(logs.lines).toEqual([]);
  });

  it.each([
    ["name", "ab", "INVALID_NAME"],
    ["type", "CLUB", "INVALID_TYPE"],
    ["locale", "DE", "INVALID_LOCALE"],
    ["country", " ", "INVALID_COUNTRY"],
  ])("with a wrong %s is refused as before", async (field, value, error) => {
    await expectRefused(await send(form(png(), { [field]: value })), 400, error);
    expect(storage.uploads).toEqual([]);
  });
});

describe("saving", () => {
  it("keeps one of several applications sent together, and only its logo", async () => {
    captureLogs();
    // Every request sees no pending application, so the database has to decide.
    const requests = 4;
    let waiting = 0;
    let open = () => {};
    const all = new Promise<void>((resolve) => (open = resolve));
    vi.spyOn(prisma.organizationRequest, "findFirst").mockImplementation((async () => {
      if (++waiting === requests) open();
      await all;
      return null;
    }) as never);

    const responses = await Promise.all(Array.from({ length: requests }, () => send(form(png()))));
    expect(responses.map(({ status }) => status).sort()).toEqual([201, 409, 409, 409]);
    for (const response of responses.filter(({ status }) => status === 409)) {
      expect(await response.json()).toEqual({ error: "PENDING_REQUEST_EXISTS" });
    }
    const saved = await applications();
    expect(saved).toHaveLength(1);
    expect(storage.uploads).toHaveLength(requests);
    expect([...storage.files.keys()]).toEqual([saved[0].logoUrl]);
    expect(afterDouble).toHaveBeenCalledOnce();
  });

  it("refuses a second pending application before reading it", async () => {
    expect((await send()).status).toBe(201);
    const response = await send(form(png()));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "PENDING_REQUEST_EXISTS" });
    expect(storage.uploads).toEqual([]);
    expect(await applications()).toHaveLength(1);
    expect(afterDouble).toHaveBeenCalledOnce();
  });

  it("removes the logo and announces nothing when the database fails", async () => {
    vi.spyOn(prisma.organizationRequest, "create").mockRejectedValueOnce(new Error(`${email} Private`));
    const logs = captureLogs();
    await expectRefused(await send(form(png())), 500, "SERVER_ERROR");
    expect(storage.uploads).toHaveLength(1);
    expectNoneOf(logs.text(), { email, private: "Private" });
  });

  it("still answers correctly when removing the logo fails too", async () => {
    const logs = captureLogs();
    vi.spyOn(prisma.organizationRequest, "create").mockRejectedValueOnce(new Error("x"));
    vi.mocked(r2.send)
      .mockImplementationOnce((async () => ({})) as never)
      .mockImplementationOnce((async () => Promise.reject(new Error("storage"))) as never);
    await expectRefused(await send(form(png())), 500, "SERVER_ERROR");
    expect(logs.text()).toContain("R2_CLEANUP_ERROR");
  });

  it("does not happen when the upload fails", async () => {
    captureLogs();
    vi.mocked(r2.send).mockImplementationOnce((async () => Promise.reject(new Error("storage"))) as never);
    await expectRefused(await send(form(png())), 500, "SERVER_ERROR");
  });
});
