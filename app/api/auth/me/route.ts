import { verifyToken } from "@/lib/jwt";
import { prisma } from "@/lib/prisma";
import { logError } from "@/lib/safe-log";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";

export async function GET() {
  try {
    // 🍪 COOKIE (ASYNC FIX)
    const cookieStore = await cookies();
    const token = cookieStore.get("token")?.value?.trim();

    if (!token) {
      return NextResponse.json(
        { user: null, step: "no_token" },
        { status: 401 }
      );
    }

    let decoded: any;

    try {
      decoded = await verifyToken(token);
    } catch (err) {
      return NextResponse.json(
        { user: null, step: "invalid_token" },
        { status: 401 }
      );
    }

    if (!decoded?.userId) {
      return NextResponse.json(
        { user: null, step: "no_userId" },
        { status: 401 }
      );
    }

    const user = await prisma.user.findUnique({
      where: { id: decoded.userId },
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

    return NextResponse.json(
      { user: null, step: "server_error" },
      { status: 500 }
    );
  }
}
