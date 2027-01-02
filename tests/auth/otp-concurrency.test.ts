import type { Prisma, User } from "@prisma/client";
import bcrypt from "bcryptjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { POST as login } from "@/app/api/auth/login/route";
import { POST as register } from "@/app/api/auth/register/route";
import { POST as resend } from "@/app/api/auth/resend-otp/route";
import { POST as verify } from "@/app/api/auth/verify/route";
import { prisma } from "@/lib/prisma";
import { sendMail } from "../support/doubles";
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

// These requests really overlap: they use several connections to PostgreSQL.

const email = "player@zonter.test";
const code = "123456";
const body = { email, password: PASSWORD, name: "Owner", locale: "en", ageConfirmed: true };

const together = (count: number, act: (index: number) => Promise<Response>) =>
  Promise.all(Array.from({ length: count }, (_, index) => act(index)));
const count = (responses: Response[], status: number) =>
  responses.filter((response) => response.status === status).length;

async function unverifiedUser() {
  const user = await createUser({ isActive: false });
  await startRegistration(user);
  return user;
}

/**
 * Waits until this many requests queue for the account that `holder` locked.
 * It follows who blocks whom, starting at that transaction. The account is the
 * only thing it locks, so no other waiting in the database can be counted.
 */
async function waitForQueue(holder: Prisma.TransactionClient, length: number) {
  const [{ pid }] = await holder.$queryRaw<[{ pid: number }]>`
    SELECT pg_backend_pid() AS pid`;
  for (let i = 0; i < 200; i++) {
    const [{ waiting }] = await prisma.$queryRaw<[{ waiting: number }]>`
      WITH RECURSIVE queue(pid) AS (
        SELECT ${pid}::int
        UNION
        SELECT activity.pid FROM pg_stat_activity activity
        JOIN queue ON queue.pid = ANY(pg_blocking_pids(activity.pid))
      )
      SELECT count(*)::int - 1 AS waiting FROM queue`;
    if (waiting === length) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`${length} requests did not wait for the account.`);
}

afterEach(() => vi.restoreAllMocks());

describe("codes used at the same time", () => {
  it("counts exactly five of 25 wrong guesses", async () => {
    await unverifiedUser();
    await createCode(email, code);
    const responses = await together(25, () => verify(post({ email, code: WRONG_CODE })));
    expect(count(responses, 400)).toBe(4);
    expect(count(responses, 429)).toBe(21);
    expect((await prisma.emailVerification.findFirstOrThrow()).attempts).toBe(5);
    expect((await verify(post({ email, code }))).status).toBe(429);
  });

  it("signs in exactly once with the right code", async () => {
    await unverifiedUser();
    await createCode(email, code);
    const responses = await together(10, () => verify(post({ email, code })));
    expect(count(responses, 200)).toBe(1);
    // The code is used up and the account is active, so nothing is left to verify.
    expect(count(responses, 401)).toBe(9);
    expect(responses.filter((response) => sessionCookie(response))).toHaveLength(1);
    expect(await prisma.emailVerification.count()).toBe(0);
  });

  it("sends one code for ten requests from resending, login and registration", async () => {
    await unverifiedUser();
    await createCode(email, code);
    await passTime();
    await together(10, (index) =>
      [resend, login, register][index % 3](post(body))
    );
    expect(sendMail).toHaveBeenCalledOnce();
    expect(await prisma.emailVerification.count()).toBe(2);
    expect((await verify(post({ email, code: lastEmailedCode() }))).status).toBe(200);
  });

  const errors = (responses: Response[]) =>
    Promise.all(responses.map(async (response) => (await response.json()).error));
  const countOf = (list: string[], error: string) =>
    list.filter((value) => value === error).length;

  it("guesses and new codes together do not exceed the limit", async () => {
    await unverifiedUser();
    await createCode(email, code);
    await passTime();
    const guesses = (
      await Promise.all([
        together(5, () => resend(post({ email }))),
        together(20, () => verify(post({ email, code: WRONG_CODE }))),
      ])
    )[1];
    const results = await errors(guesses);
    const wrong = countOf(results, "INVALID_CODE");
    const blocked = countOf(results, "TOO_MANY_ATTEMPTS");
    // Guesses before the new code find the old one expired and do not count.
    expect(wrong + blocked + countOf(results, "CODE_EXPIRED")).toBe(20);
    expect(wrong).toBeLessThan(5);
    if (blocked > 0) expect(wrong).toBe(4);
    expect(sendMail).toHaveBeenCalledOnce();

    // Every counted guess is saved: the fifth one blocks instead of answering.
    const [newest, old] = await prisma.emailVerification.findMany({
      orderBy: { createdAt: "desc" },
    });
    expect(newest.attempts).toBe(wrong + (blocked > 0 ? 1 : 0));
    expect(newest.blockedUntil !== null).toBe(blocked > 0);
    expect(old).toMatchObject({ attempts: 0, blockedUntil: null });
  });

  it("a new code during a flood of guesses leaves exactly the guesses that were left", async () => {
    const user = await unverifiedUser();
    await createCode(email, code, { attempts: 2 });
    await passTime();
    const pending = await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${user.id} FOR UPDATE`;
        const first = resend(post({ email }));
        await waitForQueue(tx, 1);
        // The new code is first in the queue, so every guess below meets it.
        const guesses = together(20, () => verify(post({ email, code: WRONG_CODE })));
        const resends = together(4, () => resend(post({ email })));
        return { first, guesses, resends };
      },
      { timeout: 10_000 }
    );
    expect((await pending.first).status).toBe(200);
    expect((await pending.resends).map((response) => response.status)).toEqual([429, 429, 429, 429]);

    // Two of five were used before, so two more are wrong and the next blocks.
    const results = await errors(await pending.guesses);
    expect(countOf(results, "INVALID_CODE")).toBe(2);
    expect(countOf(results, "TOO_MANY_ATTEMPTS")).toBe(18);
    const newest = await prisma.emailVerification.findFirstOrThrow({
      orderBy: { createdAt: "desc" },
    });
    expect(newest.attempts).toBe(5);
    const blockLeft = newest.blockedUntil!.getTime() - Date.now();
    expect(blockLeft).toBeGreaterThan(590_000);
    expect(blockLeft).toBeLessThanOrEqual(600_000);

    // The block also stops the right code and any further code.
    expect((await verify(post({ email, code: lastEmailedCode() }))).status).toBe(429);
    await passTime();
    expect(await (await resend(post({ email }))).json()).toEqual({ error: "TOO_MANY_ATTEMPTS" });
    expect(await prisma.emailVerification.count()).toBe(2);
    expect(sendMail).toHaveBeenCalledOnce();
  });
});

describe("registrations at the same time", () => {
  it("creates one account and keeps the winner's password", async () => {
    const passwords = ["first-password", "second-password", "third-password"];
    const responses = await together(3, (index) =>
      register(post({ ...body, password: passwords[index] }))
    );
    expect(count(responses, 200)).toBe(1);
    expect(count(responses, 429)).toBe(2);
    expect(await prisma.user.count()).toBe(1);
    expect(sendMail).toHaveBeenCalledOnce();

    const winner = responses.findIndex((response) => response.status === 200);
    const { password } = await prisma.user.findFirstOrThrow();
    expect(await bcrypt.compare(passwords[winner], password)).toBe(true);
    keepRegistration(responses[winner]);
    expect((await verify(post({ email, code: lastEmailedCode() }))).status).toBe(200);
  });

  it("a double click with one password succeeds and sends one email", async () => {
    const responses = await together(2, () => register(post(body)));
    expect(count(responses, 200)).toBe(2);
    expect(await prisma.user.count()).toBe(1);
    expect(sendMail).toHaveBeenCalledOnce();
    for (const response of responses.slice(0, 1)) keepRegistration(response);
    expect((await verify(post({ email, code: lastEmailedCode() }))).status).toBe(200);
  });
});

describe("registration while the account is being verified", () => {
  const attack = () => register(post({ ...body, password: "attacker-password" }));

  async function expectOwnerKeepsTheAccount() {
    const user = await prisma.user.findFirstOrThrow();
    expect(user.isActive).toBe(true);
    expect(await bcrypt.compare(PASSWORD, user.password)).toBe(true);
  }

  it("cannot replace the password when verification finishes during hashing", async () => {
    await unverifiedUser();
    await createCode(email, code, { createdAt: new Date(Date.now() - 61_000) });
    const hash = bcrypt.hash.bind(bcrypt) as typeof bcrypt.hash;
    let verified: Response | undefined;
    vi.spyOn(bcrypt, "hash").mockImplementationOnce(async (password, rounds) => {
      verified = await verify(post({ email, code }));
      return hash(password, rounds);
    });

    const response = await attack();
    expect(verified?.status).toBe(200);
    expect(await response.json()).toEqual({ error: "USER_EXISTS" });
    await expectOwnerKeepsTheAccount();
  });

  // Google sign-in activates accounts with an ordinary update like this one.
  it("waits for a change in progress and then sees it", async () => {
    const user = await unverifiedUser();
    let finished = false;
    const response = await prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: user.id }, data: { isActive: true } });
      const pending = attack().finally(() => (finished = true));
      await waitForQueue(tx, 1);
      expect(finished).toBe(false);
      return { pending };
    }, { timeout: 10_000 });
    expect(await (await response.pending).json()).toEqual({ error: "USER_EXISTS" });
    await expectOwnerKeepsTheAccount();
  });

  async function start() {
    await prisma.emailVerification.deleteMany();
    await prisma.user.deleteMany();
    const owner = await unverifiedUser();
    await createCode(email, code, { createdAt: new Date(Date.now() - 61_000) });
    return owner;
  }

  async function expectVerificationWon(
    owner: User,
    verified: Response,
    attacked: Response
  ) {
    expect(verified.status).toBe(200);
    expect(sessionCookie(verified)).toBeDefined();
    expect(attacked.status).toBe(400);
    expect(await attacked.json()).toEqual({ error: "USER_EXISTS" });
    expect(attacked.headers.getSetCookie()).toEqual([]);

    // Exactly the owner's hash, not just any hash of the same password.
    const user = await prisma.user.findFirstOrThrow();
    expect(user).toMatchObject({ isActive: true, password: owner.password });
    expect(sendMail).not.toHaveBeenCalled();
    expect(await prisma.emailVerification.count()).toBe(0);
  }

  async function expectAttackerWon(
    owner: User,
    verified: Response,
    attacked: Response
  ) {
    // The attack really replaced the password. The account must stay inactive
    // because of that, and not because nothing happened.
    expect(attacked.status).toBe(200);
    const user = await prisma.user.findFirstOrThrow();
    expect(user).toMatchObject({ id: owner.id, isActive: false });
    expect(user.password).not.toBe(owner.password);
    expect(await bcrypt.compare("attacker-password", user.password)).toBe(true);

    expect(verified.status).toBe(401);
    expect(await verified.json()).toEqual({ error: "REGISTRATION_SESSION_EXPIRED" });
    expect(sessionCookie(verified)).toBeUndefined();

    // The owner's browser cannot activate that password with the new code
    // either, although the new code itself is valid.
    expect(sendMail).toHaveBeenCalledOnce();
    const newCode = lastEmailedCode();
    expect((await verify(post({ email, code: newCode }))).status).toBe(401);
    expect(await prisma.user.findFirstOrThrow()).toEqual(user);
    keepRegistration(attacked);
    expect((await verify(post({ email, code }))).status).toBe(400);
    expect((await verify(post({ email, code: newCode }))).status).toBe(200);
  }

  // Both requests wait for the locked account, so they really compete, and
  // PostgreSQL lets them continue in the order in which they arrived.
  it.each(["verification", "attacker"])("has the right result when the %s is first", async (first) => {
    const owner = await start();
    const verifying = () => verify(post({ email, code }));
    const queue = first === "attacker" ? [attack, verifying] : [verifying, attack];
    const responses = await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${owner.id} FOR UPDATE`;
        const pending: Promise<Response>[] = [];
        for (const request of queue) {
          pending.push(request());
          await waitForQueue(tx, pending.length);
        }
        return { pending };
      },
      { timeout: 10_000 }
    );
    const [one, two] = await Promise.all(responses.pending);
    if (first === "attacker") await expectAttackerWon(owner, two, one);
    else await expectVerificationWon(owner, one, two);
  });

  it("has one of these two results at any timing", async () => {
    for (let round = 0; round < 8; round++) {
      sendMail.mockClear();
      const owner = await start();
      const [verified, attacked] = await Promise.all([
        new Promise((resolve) => setTimeout(resolve, round * 25)).then(() =>
          verify(post({ email, code }))
        ),
        attack(),
      ]);
      const check = verified.status === 200 ? expectVerificationWon : expectAttackerWon;
      await check(owner, verified, attacked);
    }
  });
});
