import { checkAccount, REFUSALS } from "@/lib/account-access";
import { prisma } from "@/lib/prisma";
import { isDatabaseUnavailable } from "@/lib/database-error";
import { logError } from "@/lib/safe-log";
import { NextResponse } from "next/server";

export async function GET() {
  try {
    const account = await checkAccount();

    if (account.status === "no-session") {
      return NextResponse.json(
        { user: null, step: "no_token" },
        { status: 401 }
      );
    }

    if (account.status === "invalid-session") {
      return NextResponse.json(
        { user: null, step: "invalid_token" },
        { status: 401 }
      );
    }

    if (account.status !== "active") {
      const { error, status } = REFUSALS[account.status];

      return NextResponse.json(
        { user: null, step: error.toLowerCase(), error },
        { status }
      );
    }

    const user = await prisma.user.findUnique({
      where: { id: account.session.userId },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,

        organizationMembers: {
          include: {
            organization: true,
          },
        },

        organizationRequests: {
          where: {
            status: "PENDING",
          },
          select: {
            id: true,
            name: true,
            status: true,
            createdAt: true,
          },
        },
      },
    });

    return NextResponse.json({
      user,
      step: "ok",
    });
  } catch (err) {
    logError("AUTH_ME_ERROR", err);

    // The same answer as when the account check fails.
    if (isDatabaseUnavailable(err)) {
      return NextResponse.json(
        { user: null, step: "service_unavailable", error: "SERVICE_UNAVAILABLE" },
        { status: 503 }
      );
    }

    return NextResponse.json(
      { user: null, step: "server_error" },
      { status: 500 }
    );
  }
}
