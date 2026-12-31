import { NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import { isPasswordTooLong } from "@/lib/account-rules";
import { prisma } from "@/lib/prisma";
import { requireAccountApi } from "@/lib/page-auth";
import { unexpectedError } from "@/lib/database-error";
import { logError } from "@/lib/safe-log";

export async function PATCH(req: Request) {
  try {
    const account = await requireAccountApi();
    if (account instanceof Response) return account;

    const { currentPassword, newPassword, confirmPassword } = await req.json();

    if (
      typeof currentPassword !== "string" ||
      typeof newPassword !== "string" ||
      typeof confirmPassword !== "string"
    ) {
      return NextResponse.json({ error: "INVALID_PASSWORD" }, { status: 400 });
    }

    if (
      newPassword.length < 8 ||
      confirmPassword.length < 8
    ) {
      return NextResponse.json(
        { error: "PASSWORD_TOO_SHORT" },
        { status: 400 }
      );
    }

    if (isPasswordTooLong(newPassword)) {
      return NextResponse.json({ error: "PASSWORD_TOO_LONG" }, { status: 400 });
    }

    if (newPassword !== confirmPassword) {
      return NextResponse.json({ error: "PASSWORD_MISMATCH" }, { status: 400 });
    }

    const user = await prisma.user.findUnique({
      where: {
        id: account.userId,
      },
      select: {
        password: true,
        authProvider: true,
      },
    });

    if (!user) {
      return NextResponse.json({ error: "USER_NOT_FOUND" }, { status: 404 });
    }

    if (user.authProvider === "GOOGLE") {
      return NextResponse.json({ error: "GOOGLE_ACCOUNT" }, { status: 400 });
    }

    const isCurrentPasswordValid = await bcrypt.compare(
      currentPassword,
      user.password
    );

    if (!isCurrentPasswordValid) {
      return NextResponse.json(
        { error: "INVALID_CURRENT_PASSWORD" },
        { status: 400 }
      );
    }

    const hashedPassword = await bcrypt.hash(newPassword, 12);

    const updatedUser = await prisma.user.update({
      where: {
        id: account.userId,
      },
      data: {
        password: hashedPassword,
      },
      select: {
        updatedAt: true,
      },
    });

    return NextResponse.json({
      success: true,
      updatedAt: updatedUser.updatedAt,
    });
  } catch (error) {
    logError("PASSWORD_UPDATE_ERROR", error);

    const { error: code, status } = unexpectedError(error);

    return NextResponse.json({ error: code }, { status });
  }
}
