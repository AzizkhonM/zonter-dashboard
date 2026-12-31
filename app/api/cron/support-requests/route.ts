import { NextResponse } from "next/server";
import { sameDigest } from "@/lib/pending-registration";
import { prisma } from "@/lib/prisma";
import { twelveMonthsBefore } from "@/lib/retention";
import { logError } from "@/lib/safe-log";

/**
 * Vercel calls this once a day (vercel.json) and sends CRON_SECRET. Without the
 * secret nobody gets in. Vercel may skip a day or call twice: every run deletes
 * whatever has expired by then, so neither matters.
 */
export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  const authorization = req.headers.get("authorization") ?? "";
  if (!secret || !sameDigest(authorization, `Bearer ${secret}`)) {
    return NextResponse.json({ error: "UNAUTHORIZED" }, { status: 401 });
  }

  try {
    const { count } = await prisma.supportRequest.deleteMany({
      where: {
        status: "CLOSED",
        closedAt: { lte: twelveMonthsBefore(new Date()) },
      },
    });
    return NextResponse.json({ success: true, deleted: count });
  } catch (error) {
    logError("SUPPORT_REQUEST_CLEANUP_ERROR", error);
    return NextResponse.json({ error: "SERVER_ERROR" }, { status: 500 });
  }
}
