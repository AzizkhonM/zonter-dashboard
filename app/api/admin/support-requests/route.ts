import { NextResponse } from "next/server";
import { requireAdminApi } from "@/lib/page-auth";
import { prisma } from "@/lib/prisma";
import { unexpectedError } from "@/lib/database-error";
import { logError } from "@/lib/safe-log";

/** Only what the list shows. The message is loaded when a request is opened. */
export async function GET() {
  const headers = { "Cache-Control": "private, no-store" };

  try {
    const admin = await requireAdminApi();
    if (admin instanceof Response) {
      admin.headers.set("Cache-Control", headers["Cache-Control"]);
      return admin;
    }

    const requests = await prisma.supportRequest.findMany({
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        subject: true,
        status: true,
        createdAt: true,
        user: { select: { name: true, email: true } },
      },
    });

    return NextResponse.json(
      {
        success: true,
        requests: requests.map(({ user, ...request }) => ({
          ...request,
          sender: user && (user.name || user.email),
        })),
      },
      { headers },
    );
  } catch (error) {
    logError("GET_SUPPORT_REQUESTS_ERROR", error);
    const { error: code, status } = unexpectedError(error);

    return NextResponse.json({ error: code }, { status, headers });
  }
}
