import { NextResponse } from "next/server";
import { requireAccountApi } from "@/lib/page-auth";
import { unexpectedError } from "@/lib/database-error";
import { logError } from "@/lib/safe-log";
import { prisma } from "@/lib/prisma";

export async function PATCH(req: Request) {
  try {
    const account = await requireAccountApi();
    if (account instanceof Response) return account;

    const { name } = await req.json();

    if (typeof name !== "string") {
      return NextResponse.json({ error: "INVALID_NAME" }, { status: 400 });
    }

    const trimmedName = name.trim();

    if (trimmedName.length < 4) {
      return NextResponse.json({ error: "NAME_TOO_SHORT" }, { status: 400 });
    }

    const user = await prisma.user.update({
      where: {
        id: account.userId,
      },
      data: {
        name: trimmedName,
      },
      select: {
        id: true,
        name: true,
        email: true,
        updatedAt: true,
      },
    });

    return NextResponse.json({
      success: true,
      user,
    });
  } catch (error) {
    logError("PROFILE_UPDATE_ERROR", error);

    const { error: code, status } = unexpectedError(error);

    return NextResponse.json({ error: code }, { status });
  }
}
