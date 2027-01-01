import { NextResponse } from "next/server";
import { sameDigest } from "@/lib/pending-registration";
import { prisma } from "@/lib/prisma";
import { logError } from "@/lib/safe-log";

// TEMPORARY: delete this folder and its test once Preview has been checked.

const REHEARSAL_HOST = "ep-jolly-night-b1lnmg2j-pooler.c-5.eu-central-1.aws.neon.tech";

// Exactly what Neon writes after the address. Everything else is refused: in
// Prisma 6, "host" replaces the server, and "options" is sent to Neon, which can
// use it to choose another database.
const ALLOWED_PARAMETERS = [
  "?sslmode=require",
  "?sslmode=require&channel_binding=require",
  "?channel_binding=require&sslmode=require",
];

/** lib/prisma.ts has no address of its own, so Prisma uses this variable too. */
function usesRehearsal() {
  const address = process.env.DATABASE_URL;
  if (!address || !URL.canParse(address)) return false;
  const url = new URL(address);
  return (
    ["postgresql:", "postgres:"].includes(url.protocol) &&
    url.hostname === REHEARSAL_HOST &&
    ["", "5432"].includes(url.port) &&
    ALLOWED_PARAMETERS.includes(url.search)
  );
}

const answer = (body: object, status = 200) =>
  NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

/** Tells which database a Preview deployment uses. It never changes anything. */
export async function GET(req: Request) {
  if (process.env.VERCEL_ENV !== "preview") return answer({ error: "NOT_FOUND" }, 404);

  const secret = process.env.PREVIEW_DB_CHECK_SECRET;
  const authorization = req.headers.get("authorization") ?? "";
  if (!secret || !sameDigest(authorization, `Bearer ${secret}`)) {
    return answer({ error: "UNAUTHORIZED" }, 401);
  }

  // It may be Production, so no query may run. There is no connection to report.
  if (!usesRehearsal()) return answer({ environment: "preview", target: "NOT_REHEARSAL" });

  let connection = "OK";
  try {
    await prisma.$queryRaw`SELECT 1`;
  } catch (error) {
    logError("PREVIEW_DB_CHECK_FAILED", error); // Only the type and the code.
    connection = "FAILED";
  }
  return answer({ environment: "preview", target: "REHEARSAL", connection });
}
