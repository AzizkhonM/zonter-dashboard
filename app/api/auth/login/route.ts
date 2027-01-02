import { prisma } from "@/lib/prisma";
import bcrypt from "bcryptjs";
import { hasLocale } from "next-intl";
import { NextResponse } from "next/server";
import { routing } from "@/i18n/routing";
import { normalizeEmail } from "@/lib/account-rules";
import { signToken } from "@/lib/jwt";
import { setSessionCookie } from "@/lib/session-cookie";
import { sendVerificationEmail } from "@/lib/email";
import {
  canVerifyEmail,
  isClosed,
  requestCode,
  withLockedUser,
} from "@/lib/email-verification";
import {
  invalidRequest,
  readTextFields,
  rememberRegistration,
} from "@/lib/pending-registration";
import { withSafeErrors } from "@/lib/safe-log";

export const POST = withSafeErrors("LOGIN_ERROR", async (req: Request) => {
  const body = await readTextFields(req, ["email", "password"], ["locale"]);
  if (body instanceof Response) return body;
  const { password, locale } = body;
  const email = normalizeEmail(body.email);
  if (locale !== undefined && !hasLocale(routing.locales, locale)) {
    return invalidRequest();
  }

  const user = await prisma.user.findUnique({ where: { email } });

  if (!user) {
    return NextResponse.json({ error: "INVALID_CREDENTIALS" }, { status: 401 });
  }

  const valid = await bcrypt.compare(password, user.password);

  // Google accounts have no password. Older ones may still have one that somebody
  // else chose before Google confirmed the email.
  if (!valid || user.authProvider === "GOOGLE") {
    return NextResponse.json({ error: "INVALID_CREDENTIALS" }, { status: 401 });
  }

  // isActive tekshiruvi valid dan keyin — avval parolni tekshir
  if (!user.isActive) {
    const result = await withLockedUser({ id: user.id }, async (tx, account) => {
      if (account && isClosed(account)) return { status: "closed" } as const;
      return canVerifyEmail(account) && account.password === user.password
        ? requestCode(tx, account)
        : null;
    });

    if (result?.status === "closed") {
      // Without a code to enter, the code page would be a dead end.
      return NextResponse.json({ error: "ACCOUNT_INACTIVE" }, { status: 403 });
    }
    if (result?.status === "limited") {
      return NextResponse.json({ error: result.error }, { status: 429 });
    }
    if (result?.status === "issued") {
      await sendVerificationEmail(user.email, result.code, locale);
    }

    const res = NextResponse.json(
      {
        error: "Email not verified",
        code: "EMAIL_NOT_VERIFIED",
        ...(result && {
          toast: result.status === "issued" ? "new_otp" : "existing_otp",
        }),
      },
      { status: 403 }
    );
    // The password was correct, so this browser may continue the registration.
    if (result) await rememberRegistration(res, user);
    return res;
  }

  const token = await signToken({
    userId: user.id,
    role: user.role,
  });

  const res = NextResponse.json({
    success: true,
    role: user.role,
    redirectTo: user.role === "SUPER_ADMIN" ? "/admin" : "/dashboard",
  });

  setSessionCookie(res.cookies, token);

  return res;
});
