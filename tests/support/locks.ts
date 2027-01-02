import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";

/** Holds the account's row until the request waits for it, then changes it. */
export async function changeWhileWaiting(
  userId: string,
  request: () => Promise<Response>,
  change: (tx: Prisma.TransactionClient) => Promise<unknown>
) {
  const { pending } = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
    const pending = request();
    for (let i = 0; ; i++) {
      const [{ waiting }] = await prisma.$queryRaw<[{ waiting: number }]>`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`;
      if (waiting === 1) break;
      if (i === 200) throw new Error("The request did not wait.");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await change(tx);
    return { pending };
  }, { timeout: 10_000 });
  return pending;
}
