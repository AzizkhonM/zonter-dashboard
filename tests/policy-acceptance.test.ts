import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@/lib/prisma";
import { createUser as createAccount } from "./support/helpers";

type Fields = Partial<Prisma.PolicyAcceptanceUncheckedCreateInput>;

// These tests save every acceptance themselves.
const createUser = (data?: Parameters<typeof createAccount>[0]) =>
  createAccount(data, { ageConfirmed: false });

const first = { type: "AGE_18_PLUS", version: "1", locale: "EN" } as const;
const accept = (data: Fields = {}) =>
  prisma.policyAcceptance.create({ data: { userId, ...first, ...data } });
const refused = (code: string) => expect.objectContaining({ code });

let userId: string;
beforeEach(async () => {
  userId = (await createUser()).id;
});

describe("a policy acceptance", () => {
  it("has a random ID and the server's time", async () => {
    const { id, acceptedAt, ...rest } = await accept();
    // Version 4 is random: the ID does not reveal when it was created.
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    // Prisma and Node.js read the clock separately.
    expect(Math.abs(Date.now() - acceptedAt.getTime())).toBeLessThan(5_000);
    expect(rest).toEqual({ userId, ...first });
  });

  it.each(["AGE_18_PLUS", "TERMS_OF_SERVICE", "PRIVACY_POLICY"] as const)("can be for %s", async (type) => {
    expect((await accept({ type })).type).toBe(type);
  });

  it.each(["UZ", "EN", "RU"] as const)("can be in %s", async (locale) => {
    expect((await accept({ locale })).locale).toBe(locale);
  });

  it("is never created together with an account", async () => {
    expect(await prisma.policyAcceptance.count()).toBe(0);
  });

  it("needs an existing user, if it has one", async () => {
    await expect(accept({ userId: "nobody" })).rejects.toEqual(refused("P2003"));
  });

  it("disappears if the rest of the transaction fails", async () => {
    const work = prisma.$transaction(async (tx) => {
      await tx.policyAcceptance.create({ data: { userId, ...first } });
      throw new Error("later step");
    });
    await expect(work).rejects.toThrow("later step");
    expect(await prisma.policyAcceptance.count()).toBe(0);
  });
});

describe("one user, type and version", () => {
  it("can be accepted only once, in any language", async () => {
    const { id } = await accept();
    await expect(accept()).rejects.toEqual(refused("P2002"));
    await expect(accept({ locale: "RU" })).rejects.toEqual(refused("P2002"));
    expect(await prisma.policyAcceptance.findMany({ select: { id: true } })).toEqual([{ id }]);
  });

  it("allows another version, another type and another user", async () => {
    await accept();
    await accept({ version: "2" });
    await accept({ type: "TERMS_OF_SERVICE" });
    await accept({ userId: (await createUser({ email: "other@zonter.test" })).id });
    expect(await prisma.policyAcceptance.count()).toBe(4);
  });

  it("keeps the first record when a repeated one is skipped", async () => {
    const original = await accept({ acceptedAt: new Date("2027-01-01T00:00:00Z") });
    const repeated = await prisma.policyAcceptance.createMany({
      data: { userId, ...first, locale: "UZ" },
      skipDuplicates: true,
    });
    expect(repeated.count).toBe(0);
    expect(await prisma.policyAcceptance.findMany()).toEqual([original]);
  });

  it("is saved once by ten simultaneous requests", async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        prisma.policyAcceptance.createMany({ data: { userId, ...first }, skipDuplicates: true })
      )
    );
    expect(results.filter(({ count }) => count === 1)).toHaveLength(1);
    expect(await prisma.policyAcceptance.count()).toBe(1);
  });
});

describe("deleting the user", () => {
  it("keeps every record and removes only the link", async () => {
    const records = [await accept(), await accept({ version: "2" }), await accept({ type: "PRIVACY_POLICY" })];
    await prisma.user.delete({ where: { id: userId } });
    const order = { orderBy: { id: "asc" } } as const;
    expect(await prisma.policyAcceptance.findMany(order)).toEqual(
      records.map((record) => ({ ...record, userId: null })).sort((a, b) => (a.id < b.id ? -1 : 1))
    );
  });

  it("does not touch the records of others", async () => {
    const other = (await createUser({ email: "other@zonter.test" })).id;
    await accept();
    const kept = await accept({ userId: other });
    await prisma.user.delete({ where: { id: userId } });
    expect(await prisma.policyAcceptance.findUnique({ where: { id: kept.id } })).toEqual(kept);
  });

  it("works for many users who accepted the same version", async () => {
    await accept();
    for (const email of ["b@zonter.test", "c@zonter.test"])
      await accept({ userId: (await createUser({ email })).id });
    await prisma.user.deleteMany();
    expect(await prisma.policyAcceptance.count({ where: { userId: null, ...first } })).toBe(3);
  });

  it("does not count for a new account with the same email", async () => {
    await accept();
    await prisma.user.delete({ where: { id: userId } });
    userId = (await createUser()).id;
    expect(await prisma.policyAcceptance.count({ where: { userId } })).toBe(0);
    await accept();
    expect(await prisma.policyAcceptance.count()).toBe(2);
  });
});

describe("the migrated table", () => {
  it("has the approved columns", async () => {
    const columns = await prisma.$queryRaw`
      SELECT column_name::text AS name, udt_name::text AS type,
             is_nullable::text AS nullable, column_default::text AS "default"
      FROM information_schema.columns
      WHERE table_name = 'PolicyAcceptance' ORDER BY ordinal_position`;
    expect(columns).toEqual([
      { name: "id", type: "text", nullable: "NO", default: null },
      { name: "userId", type: "text", nullable: "YES", default: null },
      { name: "type", type: "PolicyType", nullable: "NO", default: null },
      { name: "version", type: "text", nullable: "NO", default: null },
      { name: "locale", type: "Locale", nullable: "NO", default: null },
      { name: "acceptedAt", type: "timestamp", nullable: "NO", default: "CURRENT_TIMESTAMP" },
    ]);
  });

  it("treats empty users as different and empties the link on deletion", async () => {
    const indexes = await prisma.$queryRaw`
      SELECT indexname::text AS name, indexdef AS definition
      FROM pg_indexes WHERE tablename = 'PolicyAcceptance' ORDER BY indexname`;
    expect(indexes).toEqual([
      {
        name: "PolicyAcceptance_pkey",
        definition: 'CREATE UNIQUE INDEX "PolicyAcceptance_pkey" ON public."PolicyAcceptance" USING btree (id)',
      },
      {
        // Without NULLS NOT DISTINCT.
        name: "PolicyAcceptance_userId_type_version_key",
        definition:
          'CREATE UNIQUE INDEX "PolicyAcceptance_userId_type_version_key" ON public."PolicyAcceptance" USING btree ("userId", type, version)',
      },
    ]);
    const keys = await prisma.$queryRaw`
      SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
      WHERE conrelid = '"PolicyAcceptance"'::regclass AND contype = 'f'`;
    expect(keys).toEqual([
      { definition: 'FOREIGN KEY ("userId") REFERENCES "User"(id) ON UPDATE CASCADE ON DELETE SET NULL' },
    ]);
  });
});
