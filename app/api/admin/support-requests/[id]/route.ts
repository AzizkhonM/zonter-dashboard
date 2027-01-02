import { NextResponse } from "next/server";
import { requireAdminApi } from "@/lib/page-auth";
import { prisma } from "@/lib/prisma";
import { unexpectedError } from "@/lib/database-error";
import { logError } from "@/lib/safe-log";

type RouteContext = { params: Promise<{ id: string }> };

const headers = { "Cache-Control": "private, no-store" };

export async function GET(_req: Request, { params }: RouteContext) {
  try {
    const admin = await requireAdminApi();
    if (admin instanceof Response) {
      admin.headers.set("Cache-Control", headers["Cache-Control"]);
      return admin;
    }

    const { id } = await params;
    const request = await prisma.supportRequest.findUnique({
      where: { id },
      select: {
        id: true,
        subject: true,
        message: true,
        status: true,
        closedAt: true,
        createdAt: true,
        user: { select: { name: true, email: true } },
      },
    });
    if (!request) {
      return NextResponse.json(
        { error: "REQUEST_NOT_FOUND" },
        { status: 404, headers },
      );
    }

    return NextResponse.json({ success: true, request }, { headers });
  } catch (error) {
    logError("GET_SUPPORT_REQUEST_ERROR", error);
    const { error: code, status } = unexpectedError(error);

    return NextResponse.json({ error: code }, { status, headers });
  }
}

/** Closes a request. That is the only change an administrator can make. */
export async function PATCH(req: Request, { params }: RouteContext) {
  try {
    const admin = await requireAdminApi();
    if (admin instanceof Response) {
      admin.headers.set("Cache-Control", headers["Cache-Control"]);
      return admin;
    }

    const body = await req.json().catch(() => null);
    if (body?.status !== "CLOSED") {
      return NextResponse.json(
        { error: "INVALID_REQUEST" },
        { status: 400, headers },
      );
    }

    const { id } = await params;
    // Only an open request: closing twice must not move the closing date, from
    // which the retention period is counted. A failed read undoes the closing.
    const { count, request } = await prisma.$transaction(async (tx) => {
      const { count } = await tx.supportRequest.updateMany({
        where: { id, status: "OPEN" },
        data: { status: "CLOSED", closedAt: new Date() },
      });

      const request = await tx.supportRequest.findUnique({
        where: { id },
        select: { id: true, status: true, closedAt: true },
      });

      return { count, request };
    });

    if (!request) {
      return NextResponse.json(
        { error: "REQUEST_NOT_FOUND" },
        { status: 404, headers },
      );
    }
    if (count === 0) {
      return NextResponse.json(
        { error: "REQUEST_ALREADY_CLOSED" },
        { status: 409, headers },
      );
    }

    return NextResponse.json({ success: true, request }, { headers });
  } catch (error) {
    logError("CLOSE_SUPPORT_REQUEST_ERROR", error);
    const { error: code, status } = unexpectedError(error);

    return NextResponse.json({ error: code }, { status, headers });
  }
}
