import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, inject, it } from "vitest";
import { POST as login } from "@/app/api/auth/login/route";
import { normalizeEmail } from "@/lib/account-rules";
import { prisma } from "@/lib/prisma";
import { assertTestDatabaseUrl } from "./support/database-guard";
import { createCode, createUser, PASSWORD, post } from "./support/helpers";

// The app normalizes every email first, so these tests write to the database
// directly. Only the database itself can refuse something here.

const RULE = "User_email_lowercase_check";
const email = "player@zonter.test";
const LETTERS = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"];

const save = (address: string) =>
  prisma.user.create({ data: { email: address, password: "unused" } });
const change = (id: string, address: string) =>
  prisma.user.update({ where: { id }, data: { email: address } });

/** PostgreSQL's code for a broken CHECK, together with the name of the rule. */
async function expectRefused(write: Promise<unknown>) {
  const error = await write.then(
    () => null,
    (reason: Error) => reason
  );
  expect(error?.message).toContain("23514");
  expect(error?.message).toContain(RULE);
}

const findRule = (client: PrismaClient) => client.$queryRaw<object[]>`
  SELECT contype::text AS type, convalidated AS validated,
         pg_get_constraintdef(oid) AS definition
  FROM pg_constraint
  WHERE conname = ${RULE} AND conrelid = '"User"'::regclass`;

const LOOKALIKES = [
  ["the Kelvin sign", "\u212Aate@zonter.test"],
  ["a dotted capital I", "\u0130van@zonter.test"],
  ["a capital E with an accent", "\u00C9lan@zonter.test"],
  ["Cyrillic capitals", "\u0418\u0412\u0410\u041D@\u041F\u041E\u0427\u0422\u0410.test"],
  ["digits, dots and a plus tag", "1.first.last+tag2@zonter.test"],
];

describe("the rule in the migrated database", () => {
  it("exists, is validated and uses the C collation", async () => {
    expect(await findRule(prisma)).toEqual([
      {
        type: "c",
        validated: true,
        definition: 'CHECK ((email = lower((email COLLATE "C"))))',
      },
    ]);
  });

  it("is the only CHECK, and only on User", async () => {
    const rules = await prisma.$queryRaw`
      SELECT conname::text AS name FROM pg_constraint
      WHERE contype = 'c' AND connamespace = 'public'::regnamespace`;
    expect(rules).toEqual([{ name: RULE }]);
  });
});

describe("adding an account", () => {
  it("accepts a lowercase email", async () => {
    await save(email);
    expect(await prisma.user.findMany()).toMatchObject([{ email }]);
  });

  it.each(LETTERS)("refuses the letter %s before and after the @", async (letter) => {
    await expectRefused(save(`play${letter}er@zonter.test`));
    await expectRefused(save(`player@zon${letter}ter.test`));
    expect(await prisma.user.count()).toBe(0);
  });

  it.each(["Player@zonter.test", "player@Zonter.test", "PLAYER@ZONTER.TEST", "pLaYeR@zOnTeR.tEsT"])(
    "refuses %s",
    async (address) => {
      await expectRefused(save(address));
      expect(await prisma.user.count()).toBe(0);
    }
  );
});

describe("changing an email", () => {
  it.each(["PLAYER@ZONTER.TEST", "Player@zonter.test", "player@zonter.tesT"])(
    "refuses %s and keeps the account as it was",
    async (address) => {
      const before = await createUser();
      await expectRefused(change(before.id, address));
      expect(await prisma.user.findMany()).toEqual([before]);
    }
  );

  it("accepts another lowercase email", async () => {
    const { id } = await createUser();
    await change(id, "other@zonter.test");
    expect(await prisma.user.findMany()).toMatchObject([{ id, email: "other@zonter.test" }]);
  });
});

describe("agreement with normalizeEmail", () => {
  it.each(LOOKALIKES)("accepts %s unchanged", async (_, address) => {
    expect(normalizeEmail(address)).toBe(address);
    const { id } = await save(address);
    await change(id, `x${address}`);
    expect(await prisma.user.findMany()).toMatchObject([{ id, email: `x${address}` }]);
  });

  it.each(LOOKALIKES)("still refuses A-Z next to %s", async (_, address) => {
    await expectRefused(save(`A${address}`));
    await save(normalizeEmail(`A${address}`));
    expect(await prisma.user.findMany()).toMatchObject([{ email: `a${address}` }]);
  });
});

describe("what already worked", () => {
  it("still allows each email only once", async () => {
    await save(email);
    await expect(save(email)).rejects.toMatchObject({ code: "P2002" });
    expect(await prisma.user.count()).toBe(1);
  });

  it("still opens an existing account", async () => {
    await createUser();
    expect((await login(post({ email, password: PASSWORD }))).status).toBe(200);
  });

  it("leaves the emails of codes without a rule", async () => {
    await createUser();
    const { id } = await createCode(email, "123456");
    await prisma.emailVerification.update({ where: { id }, data: { email: "Player@zonter.test" } });
    expect(await prisma.emailVerification.findMany()).toMatchObject([{ email: "Player@zonter.test" }]);
  });
});

// The same tables as they are just before this migration, in a schema of their
// own, so that the migration can run, and fail, without touching other tests.
// They are written with plain SQL only: the Prisma models describe the newest
// tables, so a later schema change would break them here.
describe("the migration on existing accounts", () => {
  const SCHEMA = "before_email_rule";
  const MIGRATIONS = path.resolve("prisma/migrations");
  const names = readdirSync(MIGRATIONS, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const position = names.findIndex((name) => name.endsWith("_require_lowercase_user_email"));

  const url = assertTestDatabaseUrl(inject("testDatabase").url);
  // No saved query plans: every test creates these tables again.
  const old = new PrismaClient({
    datasourceUrl: `${url}?schema=${SCHEMA}&connection_limit=1&statement_cache_size=0`,
  });

  /** Runs the whole file as one step: all of it succeeds, or none of it. */
  const migrate = (name: string) => {
    const sql = readFileSync(path.join(MIGRATIONS, name, "migration.sql"), "utf8");
    return old.$executeRawUnsafe(`DO $run$ BEGIN EXECUTE $file$${sql}$file$; END $run$`);
  };

  /** Every row, with xmin, which changes whenever PostgreSQL rewrites a row. */
  const everything = async () => ({
    users: await old.$queryRaw`SELECT xmin::text, * FROM "User" ORDER BY "id"`,
    acceptances: await old.$queryRaw`SELECT xmin::text, * FROM "PolicyAcceptance" ORDER BY "id"`,
    codes: await old.$queryRaw`SELECT xmin::text, * FROM "EmailVerification" ORDER BY "id"`,
    requests: await old.$queryRaw`SELECT xmin::text, * FROM "SupportRequest" ORDER BY "id"`,
    memberships: await old.$queryRaw`SELECT xmin::text, * FROM "OrganizationMember" ORDER BY "id"`,
  });

  const addUser = async (address: string) => {
    const id = randomUUID();
    await old.$executeRaw`
      INSERT INTO "User" ("id", "email", "password", "isActive", "updatedAt")
      VALUES (${id}, ${address}, 'unused', true, now())`;
    return id;
  };

  /** An account with its consent, a support request and a membership. */
  const addAccount = async (address: string) => {
    const userId = await addUser(address);
    const organizationId = randomUUID();
    await old.$executeRaw`
      INSERT INTO "PolicyAcceptance" ("id", "userId", "type", "version", "locale")
      VALUES (${randomUUID()}, ${userId}, 'AGE_18_PLUS', '1', 'EN')`;
    await old.$executeRaw`
      INSERT INTO "SupportRequest" ("id", "userId", "subject", "message", "updatedAt")
      VALUES (${randomUUID()}, ${userId}, 'Subject', 'Message', now())`;
    await old.$executeRaw`
      INSERT INTO "Organization" ("id", "name", "slug", "type", "updatedAt")
      VALUES (${organizationId}, 'Club', ${organizationId}, 'OTHER', now())`;
    await old.$executeRaw`
      INSERT INTO "OrganizationMember" ("id", "organizationId", "userId", "updatedAt")
      VALUES (${randomUUID()}, ${organizationId}, ${userId}, now())`;
  };

  const addCode = (address: string) => old.$executeRaw`
    INSERT INTO "EmailVerification" ("id", "email", "codeHash", "expiresAt")
    VALUES (${randomUUID()}, ${address}, 'unused', now() + interval '1 minute')`;

  beforeEach(async () => {
    await old.$executeRawUnsafe(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await old.$executeRawUnsafe(`CREATE SCHEMA ${SCHEMA}`);
    for (const name of names.slice(0, position)) await migrate(name);
    expect(await findRule(old)).toEqual([]);
  });

  afterAll(async () => {
    await old.$executeRawUnsafe(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await old.$disconnect();
  });

  it("adds the rule and changes no record", async () => {
    await addAccount(email);
    for (const [, address] of LOOKALIKES) await addAccount(address);
    await addCode(email);
    await addCode("Player@zonter.test"); // Left over from before Stage 2.
    const before = await everything();

    await migrate(names[position]);

    expect(await findRule(old)).toMatchObject([{ validated: true }]);
    expect(await everything()).toEqual(before);
    await expectRefused(addUser("Other@zonter.test"));
  });

  it.each(["Other@zonter.test", "Player@zonter.test"])(
    "fails and changes nothing while %s exists",
    async (address) => {
      await addAccount(email);
      await addAccount("last@zonter.test");
      const invalidId = await addUser(address);
      await addCode(email);
      const before = await everything();

      await expectRefused(migrate(names[position]));

      expect(await findRule(old)).toEqual([]);
      expect(await everything()).toEqual(before);

      // Once that account has been dealt with, the same migration works.
      await old.$executeRaw`
        UPDATE "User" SET "email" = 'solved@zonter.test' WHERE "id" = ${invalidId}`;
      await migrate(names[position]);
      expect(await findRule(old)).toMatchObject([{ validated: true }]);
    }
  );

  it("does not depend on the language settings of the database", async () => {
    // With this collation, a plain lower() also changes other alphabets.
    await old.$executeRawUnsafe(
      `ALTER TABLE "User" ALTER COLUMN "email" TYPE TEXT COLLATE "und-x-icu"`
    );
    await migrate(names[position]);
    for (const [, address] of LOOKALIKES) await addAccount(address);
    const saved = await old.$queryRaw<{ email: string }[]>`SELECT "email" FROM "User"`;
    expect(saved.map((user) => user.email).sort()).toEqual(
      LOOKALIKES.map(([, address]) => address).sort()
    );
    await expectRefused(addUser("Other@zonter.test"));
  });
});
