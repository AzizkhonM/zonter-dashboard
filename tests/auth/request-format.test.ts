import { describe, expect, it } from "vitest";
import { POST as login } from "@/app/api/auth/login/route";
import { POST as otpExpiry } from "@/app/api/auth/otp-expiry/route";
import { POST as register } from "@/app/api/auth/register/route";
import { POST as resend } from "@/app/api/auth/resend-otp/route";
import { POST as verify } from "@/app/api/auth/verify/route";
import { prisma } from "@/lib/prisma";
import { sendMail } from "../support/doubles";
import {
  createCode,
  createUser,
  passTime,
  PASSWORD,
  post,
  startRegistration,
  WRONG_CODE,
} from "../support/helpers";

const email = "player@zonter.test";
const code = "123456";
const credentials = { email, password: PASSWORD };
const registration = { ...credentials, name: "New Player", locale: "uz", ageConfirmed: true };

async function unverifiedUserWithCode() {
  await startRegistration(await createUser({ isActive: false }));
  await createCode(email, code);
}

/** Each request would change something or answer if it were accepted. */
const endpoints = [
  {
    name: "verify with the right code",
    route: verify,
    body: { email, code },
    prepare: unverifiedUserWithCode,
    accepted: 200,
  },
  {
    name: "verify with a wrong code",
    route: verify,
    body: { email, code: WRONG_CODE },
    prepare: unverifiedUserWithCode,
    accepted: 400,
  },
  {
    name: "resend-otp",
    route: resend,
    body: { email },
    prepare: async () => {
      await unverifiedUserWithCode();
      await passTime();
    },
    accepted: 200,
  },
  {
    name: "otp-expiry",
    route: otpExpiry,
    body: { email },
    prepare: unverifiedUserWithCode,
    accepted: 200,
  },
  {
    name: "login of a verified user",
    route: login,
    body: credentials,
    prepare: () => createUser(),
    accepted: 200,
  },
  {
    name: "login of an unverified user",
    route: login,
    body: credentials,
    prepare: () => createUser({ isActive: false }),
    accepted: 403,
  },
  {
    name: "register",
    route: register,
    body: registration,
    prepare: async () => {},
    accepted: 200,
  },
];

function send(body: unknown, contentType: string | null) {
  const request = post(body);
  if (contentType === null) request.headers.delete("content-type");
  else request.headers.set("content-type", contentType);
  return request;
}

const LIMIT = 16 * 1024;

/** Sends the parts one by one and counts how many the server asked for. */
function stream(parts: Uint8Array[], headers: Record<string, string> = {}) {
  const sent = { parts: 0, cancelled: false };
  const request = new Request("http://localhost:3000/api/test", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: new ReadableStream(
      {
        pull(controller) {
          if (sent.parts === parts.length) return controller.close();
          controller.enqueue(parts[sent.parts++]);
        },
        cancel() {
          sent.cancelled = true;
        },
      },
      { highWaterMark: 0 }
    ),
    duplex: "half",
  } as RequestInit);
  return { request, sent };
}

const bytes = (text: string) => new TextEncoder().encode(text);

const savedData = async () => ({
  users: await prisma.user.findMany({ orderBy: { id: "asc" } }),
  codes: await prisma.emailVerification.findMany({ orderBy: { id: "asc" } }),
});

describe.each(endpoints)("$name", ({ route, body, prepare, accepted }) => {
  async function expectRefused(request: Request, status: number) {
    await prepare();
    const before = await savedData();
    const response = await route(request);
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error: "INVALID_REQUEST" });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(await savedData()).toEqual(before);
    expect(sendMail).not.toHaveBeenCalled();
  }

  it.each([
    "application/json",
    "application/json; charset=utf-8",
    'Application/JSON;charset="utf-8"',
  ])("accepts %s", async (type) => {
    await prepare();
    const response = await route(send(body, type));
    expect(response.status).toBe(accepted);
    expect(await response.json()).not.toEqual({ error: "INVALID_REQUEST" });
  });

  it.each([
    "text/plain",
    "text/plain; application/json",
    "application/x-www-form-urlencoded",
    "multipart/form-data; boundary=x",
    "application/jsonp",
    "",
    null,
  ])("refuses the content type %j and changes nothing", (type) =>
    expectRefused(send(body, type), 415)
  );

  it("refuses malformed JSON and changes nothing", () =>
    expectRefused(send("{not json", "application/json"), 400));

  it("accepts a body of exactly 16 KB", async () => {
    await prepare();
    const response = await route(post(JSON.stringify(body).padEnd(LIMIT)));
    expect(response.status).toBe(accepted);
  });

  it("refuses a body one byte over 16 KB and changes nothing", () =>
    expectRefused(post(JSON.stringify(body).padEnd(LIMIT + 1)), 413));

  it("counts bytes, not characters", () =>
    expectRefused(post({ ...body, extra: "\u0436".repeat(LIMIT / 2) }), 413));

  it("refuses a declared large body without reading it", async () => {
    const { request, sent } = stream([bytes(JSON.stringify(body))], {
      "Content-Length": String(LIMIT + 1),
    });
    await expectRefused(request, 413);
    expect(sent.parts).toBe(0);
  });

  it.each([undefined, "10", "not a number"])(
    "stops reading a large body with the Content-Length %j",
    async (length) => {
      const { request, sent } = stream(
        Array<Uint8Array>(1000).fill(new Uint8Array(1024).fill(32)),
        length === undefined ? {} : { "Content-Length": length }
      );
      await expectRefused(request, 413);
      expect(sent).toEqual({ parts: 17, cancelled: true });
    }
  );

  it("refuses a large body before looking for JSON errors", () =>
    expectRefused(send("{".repeat(LIMIT + 1), "application/json"), 413));

  // PostgreSQL cannot store this character, so a query would fail.
  it.each(["\0", `${email}\0`, `player\0@zonter.test`])(
    "refuses the email %j and changes nothing",
    (value) => expectRefused(post({ ...body, email: value }), 400)
  );
});

describe.each([
  {
    name: "register",
    route: register,
    body: registration,
    prepare: async () => {},
    accepted: 200,
  },
  {
    name: "login of an unverified user",
    route: login,
    body: credentials,
    prepare: () => createUser({ isActive: false }),
    accepted: 403,
  },
])("the language in $name", ({ route, body, prepare, accepted }) => {
  it.each([
    ["uz", "Emailingizni tasdiqlang"],
    ["en", "Verify your email"],
    ["ru", "Подтвердите вашу почту"],
  ])("%j sends the matching email", async (locale, subject) => {
    await prepare();
    expect((await route(post({ ...body, locale }))).status).toBe(accepted);
    expect(sendMail).toHaveBeenCalledOnce();
    expect(sendMail.mock.lastCall![0]).toMatchObject({ to: email, subject });
  });

  it.each([
    "fr", "EN", "en-US", " en", "", "toString", "__proto__",
    ["en"], { en: true }, 1, true, null,
  ])("%j is refused before anything is saved", async (locale) => {
    await prepare();
    const before = await savedData();
    const response = await route(post({ ...body, locale }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "INVALID_REQUEST" });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(await savedData()).toEqual(before);
    expect(sendMail).not.toHaveBeenCalled();
  });
});

it("login without a language sends the default email", async () => {
  await createUser({ isActive: false });
  await login(post(credentials));
  expect(sendMail.mock.lastCall![0]).toMatchObject({ subject: "Emailingizni tasdiqlang" });
});

it("reads characters that arrive in two parts", async () => {
  const name = "\u0416\u0430\u043d\u043d\u0430 \ud83c\udfae";
  const all = bytes(JSON.stringify({ ...registration, name }));
  const { request } = stream(Array.from(all, (byte) => Uint8Array.of(byte)));
  expect((await register(request)).status).toBe(200);
  expect(await prisma.user.findFirst()).toMatchObject({ name });
});
