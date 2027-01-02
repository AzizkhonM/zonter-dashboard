import { DeleteObjectCommand } from "@aws-sdk/client-s3";
import { NextResponse } from "next/server";
import { sameDigest } from "@/lib/pending-registration";
import { prisma } from "@/lib/prisma";
import { r2 } from "@/lib/r2";
import { twelveMonthsBefore } from "@/lib/retention";
import { logError } from "@/lib/safe-log";

const BATCH_SIZE = 10;
const STORAGE_TIMEOUT_MS = 10_000;

// Exactly the names that POST /api/organizations gives to uploaded logos.
const LOGO_KEY = /^organization-logo\/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.(png|jpg|webp)$/;

type Application = { id: string; logoUrl: string | null };

async function deleteLogo({ logoUrl: key }: Application, expiredAt: Date) {
  if (!key) return;
  // Anything else may not be ours, so the application stays and is reported.
  if (!LOGO_KEY.test(key)) throw new Error("UNKNOWN_LOGO_KEY");

  // Approval hands the same file to the organization. Such a file is not ours.
  const organization = await prisma.organization.findFirst({
    where: { logoUrl: key },
    select: { id: true },
  });
  // An application that stays also keeps its file. Another expired one does not:
  // two of them would protect each other, and the file would be left behind.
  // Written out, because in SQL a NOT would miss an empty review date.
  const keptApplication = await prisma.organizationRequest.findFirst({
    where: {
      logoUrl: key,
      OR: [
        { status: { not: "REJECTED" } },
        { reviewedAt: null },
        { reviewedAt: { gt: expiredAt } },
      ],
    },
    select: { id: true },
  });
  if (organization || keptApplication) return;

  // Deleting a file that is already gone succeeds, so this can be repeated.
  await r2.send(
    new DeleteObjectCommand({ Bucket: process.env.R2_BUCKET_NAME!, Key: key }),
    { abortSignal: AbortSignal.timeout(STORAGE_TIMEOUT_MS) }
  );
}

/**
 * Vercel calls this once a day (vercel.json) and sends CRON_SECRET. It deletes
 * applications rejected at least 12 months ago: first the logo, then the row.
 * If either step fails, the row stays and the next run tries again.
 */
export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  const authorization = req.headers.get("authorization") ?? "";
  if (!secret || !sameDigest(authorization, `Bearer ${secret}`)) {
    return NextResponse.json({ error: "UNAUTHORIZED" }, { status: 401 });
  }

  const expiredAt = twelveMonthsBefore(new Date());
  // An application without a review date never matches.
  const expired = { status: "REJECTED", reviewedAt: { lte: expiredAt } } as const;
  let processed = 0;
  let deleted = 0;
  let failed = 0;

  try {
    let batch: Application[];
    let lastId = "";

    do {
      batch = await prisma.organizationRequest.findMany({
        // Moves past failed applications, so each is tried once per run.
        where: { ...expired, id: { gt: lastId } },
        orderBy: { id: "asc" },
        take: BATCH_SIZE,
        select: { id: true, logoUrl: true },
      });

      await Promise.all(
        batch.map(async (application) => {
          try {
            await deleteLogo(application, expiredAt);
            // Zero when another run was faster.
            const { count } = await prisma.organizationRequest.deleteMany({
              where: { ...expired, id: application.id },
            });
            deleted += count;
          } catch (error) {
            failed++;
            logError("ORGANIZATION_APPLICATION_CLEANUP_ERROR", error);
          }
        })
      );

      processed += batch.length;
      lastId = batch.at(-1)?.id ?? lastId;
    } while (batch.length === BATCH_SIZE);

    return NextResponse.json({ success: failed === 0, processed, deleted, failed });
  } catch (error) {
    logError("ORGANIZATION_APPLICATION_CLEANUP_ERROR", error);
    return NextResponse.json({ error: "SERVER_ERROR" }, { status: 500 });
  }
}
