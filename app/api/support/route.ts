import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { prisma } from "@/lib/prisma";
import { verifyToken } from "@/lib/jwt";
import { notifyTelegram } from "@/lib/telegram";
import { logError } from "@/lib/safe-log";
import { MAX_MESSAGE_LENGTH, MAX_SUBJECT_LENGTH } from "@/lib/support-request";

export async function POST(req: Request) {
  try {
    const cookieStore = await cookies();
    const token = cookieStore.get("token")?.value;

    if (!token) {
      return NextResponse.json({ error: "UNAUTHORIZED" }, { status: 401 });
    }

    let payload;

    try {
      payload = await verifyToken(token);
    } catch {
      return NextResponse.json({ error: "INVALID_TOKEN" }, { status: 401 });
    }

    let body: { subject?: unknown; message?: unknown } | null;

    try {
      body = await req.json();
    } catch {
      body = null;
    }

    // Valid JSON can also be null, a list or plain text.
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return NextResponse.json({ error: "INVALID_REQUEST" }, { status: 400 });
    }

    const { subject, message } = body;

    if (typeof subject !== "string" || typeof message !== "string") {
      return NextResponse.json({ error: "INVALID_REQUEST" }, { status: 400 });
    }

    const trimmedSubject = subject.trim();
    const trimmedMessage = message.trim();

    if (trimmedSubject.length < 3) {
      return NextResponse.json({ error: "SUBJECT_TOO_SHORT" }, { status: 400 });
    }

    if (trimmedMessage.length < 10) {
      return NextResponse.json({ error: "MESSAGE_TOO_SHORT" }, { status: 400 });
    }

    // The form does not accept longer texts.
    if (
      trimmedSubject.length > MAX_SUBJECT_LENGTH ||
      trimmedMessage.length > MAX_MESSAGE_LENGTH
    ) {
      return NextResponse.json({ error: "INVALID_REQUEST" }, { status: 400 });
    }

    const user = await prisma.user.findUnique({
      where: { id: payload.userId },
      select: { id: true },
    });

    if (!user) {
      return NextResponse.json({ error: "USER_NOT_FOUND" }, { status: 404 });
    }

    await prisma.supportRequest.create({
      data: {
        userId: user.id,
        subject: trimmedSubject,
        message: trimmedMessage,
      },
    });

    notifyTelegram("SUPPORT_REQUEST");

    return NextResponse.json({
      success: true,
    });
  } catch (error) {
    logError("SUPPORT_REQUEST_ERROR", error);

    return NextResponse.json({ error: "SERVER_ERROR" }, { status: 500 });
  }
}
