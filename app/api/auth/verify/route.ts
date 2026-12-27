import { NextResponse } from "next/server";
import {
  canVerifyEmail,
  checkCode,
  withLockedUser,
} from "@/lib/email-verification";
import { signToken } from "@/lib/jwt";
import {
  readRegistration,
  readTextFields,
  registrationExpired,
} from "@/lib/pending-registration";
import { setSessionCookie } from "@/lib/session-cookie";
import { notifyTelegram } from "@/lib/telegram";
import { withSafeErrors } from "@/lib/safe-log";

const refuse = (error: string, status = 400) =>
  NextResponse.json({ error }, { status });

export const POST = withSafeErrors("VERIFY_ERROR", async (req: Request) => {
  const body = await readTextFields(req, ["email", "code"]);
  if (body instanceof Response) return body;
  const { email, code } = body;

  const registration = await readRegistration();
  if (!registration) return registrationExpired();

  const result = await withLockedUser(
    { id: registration.userId },
    async (tx, account) => {
      if (
        !canVerifyEmail(account) ||
        account.email !== email ||
        !registration.isFor(account)
      ) {
        return { status: "registration_expired" } as const;
      }

      const check = await checkCode(tx, account, code);
      if (check.status !== "correct") return check;

      const user = await tx.user.update({
        where: { id: account.id, isActive: false },
        data: { isActive: true },
      });
      // All of them: an older code must not work after the newest is used.
      await tx.emailVerification.deleteMany({ where: { email: account.email } });
      return { status: "verified", user } as const;
    }
  );

  switch (result.status) {
    case "registration_expired":
      return registrationExpired();
    case "missing":
      return refuse("NO_VERIFICATION_FOUND");
    case "blocked":
      return refuse("TOO_MANY_ATTEMPTS", 429);
    case "expired":
      return refuse("CODE_EXPIRED");
    case "wrong":
      return refuse("INVALID_CODE");
    case "now_blocked":
      return NextResponse.json(
        {
          error: "TOO_MANY_ATTEMPTS",
          code: "TOO_MANY_ATTEMPTS",
          blockedUntil: result.blockedUntil,
        },
        { status: 429 }
      );
  }

  const { user } = result;
  const token = await signToken({
    userId: user.id,
    role: user.role,
  });

  const res = NextResponse.json({ success: true });

  setSessionCookie(res.cookies, token);
  // The registration cookie stays: by the time this answer arrives, it may
  // belong to a newer registration. For this account it no longer works.

  notifyTelegram(
    `🆕 <b>New Zonter user verified</b>\n\n` +
      `👤 <b>Name:</b> ${user.name ?? "—"}\n` +
      `📧 <b>Email:</b> ${user.email}\n` +
      `🆔 <b>User ID:</b> <code>${user.id}</code>\n` +
      `🔑 <b>Provider:</b> Email & Password`
  );

  return res;
});
