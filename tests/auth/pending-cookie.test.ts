import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST as otpExpiry } from "@/app/api/auth/otp-expiry/route";
import { POST as register } from "@/app/api/auth/register/route";
import { POST as resend } from "@/app/api/auth/resend-otp/route";
import { POST as verify } from "@/app/api/auth/verify/route";
import { verifyToken } from "@/lib/jwt";
import { prisma } from "@/lib/prisma";
import { PENDING_REGISTRATION_COOKIE as PENDING } from "@/lib/session-cookie";
import type { NextResponse } from "next/server";
import { cookieJar, sendMail } from "../support/doubles";
import {
  createCode,
  lastEmailedCode,
  passTime,
  PASSWORD,
  post,
  sessionCookie,
} from "../support/helpers";

// Two tabs share one registration cookie. Tab A registers and verifies its
// email, but the answer only arrives once tab B has registered another one.

const [emailA, emailB] = ["a@zonter.test", "b@zonter.test"];
const details = (email: string) => ({
  email,
  password: PASSWORD,
  name: "Player",
  locale: "en",
  ageConfirmed: true,
});
const routes = { verify, "resend-otp": resend, "otp-expiry": otpExpiry };

/** Applies the cookie of a response as the browser does when it arrives. */
function arrive(response: Response) {
  const cookie = (response as NextResponse).cookies.get(PENDING);
  if (cookie?.value) cookieJar.set(PENDING, cookie.value);
  else if (cookie) cookieJar.values.delete(PENDING);
}

async function start(email: string) {
  const response = await register(post(details(email)));
  expect(response.status).toBe(200);
  return { response, code: lastEmailedCode() };
}

const findUser = (email: string) => prisma.user.findUniqueOrThrow({ where: { email } });

async function expectExpired(response: Response) {
  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ error: "REGISTRATION_SESSION_EXPIRED" });
  expect(response.headers.getSetCookie()).toEqual([]);
}

let codeA: string;
let codeB: string;
let cookieA: string;
let cookieB: string;

beforeEach(async () => {
  const a = await start(emailA);
  arrive(a.response);
  codeA = a.code;
  cookieA = cookieJar.get(PENDING)!.value;

  const verified = await verify(post({ email: emailA, code: codeA }));
  expect(verified.status).toBe(200);

  const b = await start(emailB);
  arrive(b.response);
  codeB = b.code;
  cookieB = cookieJar.get(PENDING)!.value;

  arrive(verified);
});

afterEach(() => vi.useRealTimers());

it("a late success in tab A leaves the cookie of tab B alone", () => {
  expect(cookieB).not.toBe(cookieA);
  expect(cookieJar.get(PENDING)?.value).toBe(cookieB);
});

it("tab B can still verify, and signs in to its own account", async () => {
  const response = await verify(post({ email: emailB, code: codeB }));
  expect(response.status).toBe(200);
  const user = await findUser(emailB);
  expect(user.isActive).toBe(true);
  expect(await verifyToken(sessionCookie(response)!.value)).toMatchObject({ userId: user.id });
});

it("tab B can still load its timer, get a new code and verify with it", async () => {
  expect((await otpExpiry(post({ email: emailB }))).status).toBe(200);
  await passTime();
  expect((await resend(post({ email: emailB }))).status).toBe(200);
  const newCode = lastEmailedCode();
  expect(sendMail.mock.lastCall![0].to).toBe(emailB);

  expect((await verify(post({ email: emailB, code: newCode }))).status).toBe(200);
  expect((await findUser(emailB)).isActive).toBe(true);
});

it("the cookie of tab B does not work for the account of tab A", async () => {
  for (const route of Object.values(routes)) {
    await expectExpired(await route(post({ email: emailA, code: codeA })));
  }
});

it.each(Object.entries(routes))(
  "a used cookie is refused by %s, even with a valid code",
  async (_, route) => {
    cookieJar.set(PENDING, cookieA);
    await createCode(emailA, codeA);
    const before = await findUser(emailA);
    sendMail.mockClear();

    await expectExpired(await route(post({ email: emailA, code: codeA })));
    await expectExpired(await route(post({ email: emailB, code: codeB })));

    expect(await findUser(emailA)).toEqual(before);
    expect((await findUser(emailB)).isActive).toBe(false);
    expect(sendMail).not.toHaveBeenCalled();
  }
);

it("a used cookie does not allow registering the verified email again", async () => {
  cookieJar.set(PENDING, cookieA);
  const before = await findUser(emailA);
  sendMail.mockClear();

  const response = await register(post({ ...details(emailA), password: "another-password" }));
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: "USER_EXISTS" });
  expect(response.headers.getSetCookie()).toEqual([]);
  expect(await findUser(emailA)).toEqual(before);
  expect(sendMail).not.toHaveBeenCalled();
});

it("the cookie of tab B works for an hour and is refused afterwards", async () => {
  const minutesLater = (minutes: number) => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + minutes * 60_000 });
  };
  minutesLater(59);
  expect((await otpExpiry(post({ email: emailB }))).status).toBe(200);
  minutesLater(2);
  for (const route of Object.values(routes)) {
    await expectExpired(await route(post({ email: emailB, code: codeB })));
  }
});

it("a missing, changed or invalid cookie is refused", async () => {
  const [header, payload, signature] = cookieB.split(".");
  const mixed = [header, payload, cookieA.split(".")[2]].join(".");
  for (const value of ["", "nonsense", mixed, `${header}.${payload}.`, `x${signature}`]) {
    cookieJar.set(PENDING, value);
    for (const route of Object.values(routes)) {
      await expectExpired(await route(post({ email: emailB, code: codeB })));
    }
  }
  expect((await findUser(emailB)).isActive).toBe(false);
});
