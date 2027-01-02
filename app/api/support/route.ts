import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireAccountApi } from "@/lib/page-auth";
import { notifyTelegram } from "@/lib/telegram";
import { unexpectedError } from "@/lib/database-error";
import { logError } from "@/lib/safe-log";
import { MAX_MESSAGE_LENGTH, MAX_SUBJECT_LENGTH } from "@/lib/support-request";

export async function POST(req: Request) {
  try {
    const account = await requireAccountApi();
    if (account instanceof Response) return account;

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

    await prisma.supportRequest.create({
      data: {
        userId: account.userId,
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

    const { error: code, status } = unexpectedError(error);

    return NextResponse.json({ error: code }, { status });
  }
}
