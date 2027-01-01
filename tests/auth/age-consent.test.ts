import { createHash } from "node:crypto";
import { jwtVerify, SignJWT } from "jose";
import type { NextResponse } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { POST as login } from "@/app/api/auth/login/route";
import { POST as otpExpiry } from "@/app/api/auth/otp-expiry/route";
import { POST as register } from "@/app/api/auth/register/route";
import { POST as resend } from "@/app/api/auth/resend-otp/route";
import { POST as verify } from "@/app/api/auth/verify/route";
import { verifyToken } from "@/lib/jwt";
import { deriveKey } from "@/lib/pending-registration";
import { AGE_POLICY, readAgeConsent, restoreAgeConsent } from "@/lib/policy-acceptance";
import { prisma } from "@/lib/prisma";
import { PENDING_REGISTRATION_COOKIE as PENDING } from "@/lib/session-cookie";
import { cookieJar, sendMail } from "../support/doubles";
import {
  createCode,
  createUser,
  keepRegistration,
  lastEmailedCode,
  passTime,
  PASSWORD,
  post,
  sessionCookie,
  startRegistration,
  WRONG_CODE,
} from "../support/helpers";

const email = "player@zonter.test";
const body = { email, password: PASSWORD, name: "New Player", locale: "en", ageConfirmed: true };
const notTrue = [undefined, null, false, "true", 1, "", {}, [true]];

const start = async (changes = {}) => keepRegistration(await register(post({ ...body, ...changes })));
const logIn = async () => keepRegistration(await login(post({ email, password: PASSWORD, locale: "en" })));
const user = () => prisma.user.findUniqueOrThrow({ where: { email } });
const acceptances = () => prisma.policyAcceptance.findMany();
const codes = () => prisma.emailVerification.findMany({ orderBy: { id: "asc" } });

async function expectAnswer(response: Response, status: number, error: string) {
  expect([response.status, await response.json()]).toEqual([status, { error }]);
  expect(response.headers.getSetCookie()).toEqual([]);
}

/** Nothing about the account, its codes or its session has changed. */
async function expectAgeQuestion(request: () => Promise<Response>) {
  const before = [await user(), await codes()];
  await expectAnswer(await request(), 400, "AGE_CONFIRMATION_REQUIRED");
  expect([await user(), await codes()]).toEqual(before);
  expect(await acceptances()).toEqual([]);
}

async function expectVerified(response: Response, locale = "EN") {
  expect(response.status).toBe(200);
  const { id, isActive } = await user();
  expect(isActive).toBe(true);
  expect(await verifyToken(sessionCookie(response)!.value)).toMatchObject({ userId: id });
  expect(await acceptances()).toEqual([
    expect.objectContaining({ userId: id, type: "AGE_18_PLUS", version: "1", locale }),
  ]);
}

/** A registration cookie with the right signature but another content. */
async function changeCookie(change: (payload: Record<string, unknown>) => object) {
  const key = deriveKey("pending-registration");
  const { payload } = await jwtVerify(cookieJar.get(PENDING)!.value, key);
  const token = await new SignJWT({ ...change(payload) }).setProtectedHeader({ alg: "HS256" }).sign(key);
  cookieJar.set(PENDING, token);
}

afterEach(() => vi.restoreAllMocks());

describe("the published statement", () => {
  // If this fails, do not change the checksum: publish a new version instead.
  it("is unchanged since version 1 was published", () => {
    const checksum = createHash("sha256").update(JSON.stringify(AGE_POLICY)).digest("hex");
    expect(checksum).toBe("15ead177db4619b9baba7ecc0f371450a5b984706e06ea796084bef6573a9b9d");
  });

  it.each(["uz", "en", "ru"])("is accepted in %s", (locale) => {
    expect(readAgeConsent(true, locale)).toEqual({ version: "1", locale });
  });

  it.each(notTrue)("is not accepted with %j", (value) => {
    expect(readAgeConsent(value, "en")).toBeNull();
  });

  it.each([undefined, null, "", "EN", "fr", "toString", ["en"]])("is not accepted in the language %j", (locale) => {
    expect(readAgeConsent(true, locale)).toBeNull();
    expect(restoreAgeConsent({ version: "1", locale })).toBeNull();
  });

  it.each([undefined, null, true, "1", {}, { locale: "en" }, { version: 1, locale: "en" }, { version: "0", locale: "en" }])(
    "is not restored from %j",
    (value) => expect(restoreAgeConsent(value)).toBeNull()
  );
});

describe("registration", () => {
  it.each(notTrue)("with ageConfirmed %j saves, sends and remembers nothing", async (ageConfirmed) => {
    const queries = [vi.spyOn(prisma.user, "findUnique"), vi.spyOn(prisma, "$transaction")];
    await expectAnswer(await register(post({ ...body, ageConfirmed })), 400, "AGE_CONFIRMATION_REQUIRED");
    queries.forEach((query) => expect(query).not.toHaveBeenCalled());
    expect(await prisma.user.count()).toBe(0);
    expect(await codes()).toEqual([]);
    expect(sendMail).not.toHaveBeenCalled();
  });

  it("without a language is refused", async () => {
    await expectAnswer(await register(post({ ...body, locale: undefined })), 400, "INVALID_REQUEST");
    expect(await prisma.user.count()).toBe(0);
  });

  it("without consent does not change a pending account", async () => {
    await start();
    await passTime();
    const before = [await user(), await codes()];
    await register(post({ ...body, password: "other-password", ageConfirmed: false }));
    expect([await user(), await codes()]).toEqual(before);
  });

  it("saves no acceptance before the email is verified", async () => {
    expect((await start()).status).toBe(200);
    await resend(post({ email }));
    await otpExpiry(post({ email }));
    await verify(post({ email, code: WRONG_CODE }));
    expect((await user()).isActive).toBe(false);
    expect(await acceptances()).toEqual([]);
  });

  it("of an active account changes nothing", async () => {
    await createUser({}, { ageConfirmed: false });
    await expectAnswer(await register(post(body)), 400, "USER_EXISTS");
    expect(await acceptances()).toEqual([]);
  });
});

describe("verification after a registration", () => {
  it.each([["uz", "UZ"], ["en", "EN"], ["ru", "RU"]])("in %s saves one acceptance in %s", async (locale, saved) => {
    await start({ locale });
    await expectVerified(await verify(post({ email, code: lastEmailedCode() })), saved);
  });

  it("takes the time, version and account only from the server", async () => {
    const other = await createUser({ email: "other@zonter.test" }, { ageConfirmed: false });
    const forged = { acceptedAt: "2000-01-01T00:00:00Z", version: "9", type: "PRIVACY_POLICY", userId: other.id };
    await start({ ...forged, ageConsent: forged });
    await expectVerified(await verify(post({ email, code: lastEmailedCode(), ...forged, ageConsent: forged })));
    const [{ acceptedAt }] = await acceptances();
    expect(Math.abs(Date.now() - acceptedAt.getTime())).toBeLessThan(5_000);
  });

  it("still has the consent after a new code", async () => {
    await start();
    await passTime();
    expect(keepRegistration(await resend(post({ email }))).status).toBe(200);
    await expectVerified(await verify(post({ email, code: lastEmailedCode() })));
  });

  it("saves nothing for a wrong, expired or blocked code", async () => {
    await start();
    const code = lastEmailedCode();
    await expectAnswer(await verify(post({ email, code: WRONG_CODE })), 400, "INVALID_CODE");
    await passTime();
    await expectAnswer(await verify(post({ email, code })), 400, "CODE_EXPIRED");
    await createCode(email, "123456", { blockedUntil: new Date(Date.now() + 60_000) });
    await expectAnswer(await verify(post({ email, code: "123456" })), 429, "TOO_MANY_ATTEMPTS");
    expect(await acceptances()).toEqual([]);
  });

  it("succeeds once for ten simultaneous requests", async () => {
    await start();
    const code = lastEmailedCode();
    const responses = await Promise.all(Array.from({ length: 10 }, () => verify(post({ email, code }))));
    const [success, ...rest] = responses.sort((a, b) => a.status - b.status);
    await expectVerified(success);
    for (const response of rest) await expectAnswer(response, 401, "REGISTRATION_SESSION_EXPIRED");
  });

  it("does not reopen an account that has an earlier acceptance", async () => {
    await start();
    const earlier = await prisma.policyAcceptance.create({
      data: {
        userId: (await user()).id,
        type: "AGE_18_PLUS",
        version: "1",
        locale: "RU",
        acceptedAt: new Date("2026-01-01T00:00:00Z"),
      },
    });
    const before = [await user(), await codes()];
    await expectAnswer(
      await verify(post({ email, code: lastEmailedCode() })),
      401,
      "REGISTRATION_SESSION_EXPIRED"
    );
    expect([await user(), await codes()]).toEqual(before);
    expect(before[0]).toMatchObject({ isActive: false });
    expect(await acceptances()).toEqual([earlier]);
  });
});

describe("verification without a consent in the cookie", () => {
  const confirmed = (code: string, locale = "en") => verify(post({ email, code, ageConfirmed: true, locale }));

  it("after a login asks first, and the same code then works", async () => {
    await createUser({ isActive: false });
    await logIn();
    const code = lastEmailedCode();
    expect(await (await otpExpiry(post({ email }))).json()).toMatchObject({ ageConfirmationRequired: true });
    await expectAgeQuestion(() => verify(post({ email, code })));
    await expectVerified(await confirmed(code, "ru"), "RU");
  });

  it("does not count attempts, whatever the code is, and does not reveal it", async () => {
    await createUser({ isActive: false });
    await logIn();
    for (const code of [lastEmailedCode(), ...Array<string>(6).fill(WRONG_CODE)])
      await expectAgeQuestion(() => verify(post({ email, code })));
  });

  it("does not avoid a block or an expired code", async () => {
    await startRegistration(await createUser({ isActive: false }), null);
    await createCode(email, "111111", { blockedUntil: new Date(Date.now() + 60_000) });
    await expectAgeQuestion(() => verify(post({ email, code: "111111" })));
    await expectAnswer(await confirmed("111111"), 429, "TOO_MANY_ATTEMPTS");
    await prisma.emailVerification.deleteMany();
    await createCode(email, "111111", { expiresAt: new Date(Date.now() - 1) });
    await expectAnswer(await confirmed("111111"), 400, "CODE_EXPIRED");
    expect(await acceptances()).toEqual([]);
  });

  it("counts wrong codes once the age is confirmed", async () => {
    await startRegistration(await createUser({ isActive: false }), null);
    await createCode(email, "123456");
    await expectAnswer(await confirmed(WRONG_CODE), 400, "INVALID_CODE");
    expect(await codes()).toMatchObject([{ attempts: 1 }]);
    expect(await acceptances()).toEqual([]);
  });

  it.each(notTrue.slice(1))("refuses ageConfirmed %j, even with a consent in the cookie", async (ageConfirmed) => {
    await start();
    await expectAgeQuestion(() => verify(post({ email, code: lastEmailedCode(), ageConfirmed, locale: "en" })));
  });

  it("needs to know the language", async () => {
    await createUser({ isActive: false });
    await logIn();
    const code = lastEmailedCode();
    await expectAgeQuestion(() => verify(post({ email, code, ageConfirmed: true })));
    await expectAnswer(await confirmed(code, "fr"), 400, "INVALID_REQUEST");
    expect(await acceptances()).toEqual([]);
  });

  it("asks again when the version in the cookie is outdated", async () => {
    await start();
    await changeCookie((payload) => ({ ...payload, ageConsent: { version: "0", locale: "en" } }));
    await expectAgeQuestion(() => verify(post({ email, code: lastEmailedCode() })));
  });

  it("does not help a browser without a registration", async () => {
    await createUser({ isActive: false });
    await createCode(email, "123456");
    await expectAnswer(await confirmed("123456"), 401, "REGISTRATION_SESSION_EXPIRED");
    await startRegistration(await createUser({ email: "other@zonter.test", isActive: false }));
    await expectAnswer(await confirmed("123456"), 401, "REGISTRATION_SESSION_EXPIRED");
    expect(await acceptances()).toEqual([]);
  });
});

describe("a consent belongs to one registration", () => {
  it("a later login in the same browser does not inherit it", async () => {
    await start();
    await logIn();
    await expectAgeQuestion(() => verify(post({ email, code: lastEmailedCode() })));
  });

  it("a registration after a login brings its own", async () => {
    await createUser({ isActive: false });
    await logIn();
    await start({ locale: "ru" });
    await expectVerified(await verify(post({ email, code: lastEmailedCode() })), "RU");
  });

  it("it ends when somebody registers with another password", async () => {
    await start({ password: "attacker-password", locale: "ru" });
    const attacker = cookieJar.get(PENDING)!.value;
    await passTime();
    await start();
    const owner = cookieJar.get(PENDING)!.value;
    const code = lastEmailedCode();

    cookieJar.set(PENDING, attacker);
    await expectAnswer(await verify(post({ email, code })), 401, "REGISTRATION_SESSION_EXPIRED");
    expect(await acceptances()).toEqual([]);

    cookieJar.set(PENDING, owner);
    await expectVerified(await verify(post({ email, code })));
  });

  it("it cannot be moved to another account", async () => {
    await start();
    const other = await createUser({ email: "other@zonter.test", isActive: false });
    await createCode(other.email, "123456");
    await changeCookie((payload) => ({ ...payload, sub: other.id }));
    await expectAnswer(
      await verify(post({ email: other.email, code: "123456" })),
      401,
      "REGISTRATION_SESSION_EXPIRED"
    );
    expect(await acceptances()).toEqual([]);
  });

  it("it cannot be added without the server's key", async () => {
    await createUser({ isActive: false });
    await logIn();
    const [header, payload, signature] = cookieJar.get(PENDING)!.value.split(".");
    const content = JSON.parse(Buffer.from(payload, "base64url").toString());
    content.ageConsent = { version: "1", locale: "en" };
    const changed = Buffer.from(JSON.stringify(content)).toString("base64url");
    cookieJar.set(PENDING, [header, changed, signature].join("."));
    await expectAnswer(await verify(post({ email, code: lastEmailedCode() })), 401, "REGISTRATION_SESSION_EXPIRED");
  });

  it("only the registration cookie is used", async () => {
    const names = (response: Response) => (response as NextResponse).cookies.getAll().map(({ name }) => name);
    expect(names(await start())).toEqual([PENDING]);
    expect(names(await verify(post({ email, code: lastEmailedCode() })))).toEqual(["token"]);
  });

  it("nothing remains when an unverified account is deleted", async () => {
    await start();
    await prisma.user.deleteMany();
    await expectAnswer(
      await verify(post({ email, code: lastEmailedCode() })),
      401,
      "REGISTRATION_SESSION_EXPIRED"
    );
    expect(await acceptances()).toEqual([]);
  });
});

describe("when saving fails", () => {
  /** PostgreSQL itself refuses the change, inside the real transaction. */
  async function withBrokenTable(table: string, change: string, work: () => Promise<void>) {
    await prisma.$executeRawUnsafe(
      `CREATE FUNCTION refuse() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$ LANGUAGE plpgsql`
    );
    try {
      await prisma.$executeRawUnsafe(
        `CREATE TRIGGER refuse BEFORE ${change} ON "${table}" FOR EACH ROW EXECUTE FUNCTION refuse()`
      );
      await work();
    } finally {
      await prisma.$executeRawUnsafe(`DROP FUNCTION refuse() CASCADE`);
    }
  }

  it.each([
    ["the acceptance", "PolicyAcceptance", "INSERT"],
    ["the activation", "User", "UPDATE"],
    ["the removal of the codes", "EmailVerification", "DELETE"],
  ])("%s, everything is undone and the same code still works", async (_what, table, change) => {
    await start();
    const code = lastEmailedCode();
    const before = [await user(), await codes()];
    vi.spyOn(console, "error").mockImplementation(() => {});

    await withBrokenTable(table, change, async () => {
      const failure = await verify(post({ email, code })).catch((error: unknown) => error);
      // No response at all, so no session cookie either.
      expect(failure).toBeInstanceOf(Error);
      expect([await user(), await codes()]).toEqual(before);
      expect(await acceptances()).toEqual([]);
    });

    await expectVerified(await verify(post({ email, code })));
  });
});

it("an active account without an acceptance signs in as before", async () => {
  await createUser({}, { ageConfirmed: false });
  const response = await login(post({ email, password: PASSWORD }));
  expect(response.status).toBe(200);
  expect(sessionCookie(response)).toBeDefined();
  expect(await acceptances()).toEqual([]);
});
