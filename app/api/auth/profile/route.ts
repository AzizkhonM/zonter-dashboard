import { requireAccountApi } from "@/lib/page-auth";
import { prisma } from "@/lib/prisma";
import { unexpectedError } from "@/lib/database-error";
import { logError } from "@/lib/safe-log";
import { NextResponse } from "next/server";

export async function GET() {
  try {
    const account = await requireAccountApi({ user: null });
    if (account instanceof Response) return account;

    // 👤 GET PROFILE
    const user = await prisma.user.findUnique({
      where: { id: account.userId },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        authProvider: true, // ← SHU YERGA
        isActive: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    if (!user) {
      return NextResponse.json(
        { user: null, error: "USER_NOT_FOUND" },
        { status: 404 }
      );
    }

    return NextResponse.json({
      user,
    });
  } catch (err) {
    logError("AUTH_PROFILE_ERROR", err);

    const { error, status } = unexpectedError(err);

    return NextResponse.json({ user: null, error }, { status });
  }
}
