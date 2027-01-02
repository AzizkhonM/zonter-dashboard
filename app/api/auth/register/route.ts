import { Prisma } from "@prisma/client";
import bcrypt from "bcryptjs";
import { hasLocale } from "next-intl";
import { NextResponse } from "next/server";
import { routing } from "@/i18n/routing";
import {
  isNameTooShort,
  isPasswordTooLong,
  isPasswordTooShort,
  isValidEmail,
  normalizeEmail,
} from "@/lib/account-rules";
import { sendVerificationEmail } from "@/lib/email";
import {
  canVerifyEmail,
  OPENED_BEFORE,
  requestCode,
  withLockedUser,
} from "@/lib/email-verification";
import {
  invalidRequest,
  readTextFields,
  rememberRegistration,
} from "@/lib/pending-registration";
import { readAgeConsent } from "@/lib/policy-acceptance";
import { prisma } from "@/lib/prisma";
import { logError } from "@/lib/safe-log";

type Details = { email: string; password: string; name: string };

function findProblem({ email, password, name }: Details) {
  if (isNameTooShort(name)) return "NAME_TOO_SHORT";
  if (!isValidEmail(email)) return "INVALID_EMAIL";
  if (isPasswordTooShort(password)) return "PASSWORD_TOO_SHORT";
  if (isPasswordTooLong(password)) return "PASSWORD_TOO_LONG";
  return null;
}

/**
 * Creates the account, or continues an unverified one. Returns null if the
 * account changed while the password was being hashed.
 */
async function saveRegistration({ email, password, name }: Details) {
  const before = await prisma.user.findUnique({
    where: { email },
    include: OPENED_BEFORE,
  });
  if (before && !canVerifyEmail(before)) return { status: "exists" } as const;

  const samePassword =
    before !== null && (await bcrypt.compare(password, before.password));
  const passwordHash = samePassword
    ? before.password
    : await bcrypt.hash(password, 10);

  try {
    return await withLockedUser({ email }, async (tx, current) => {
      if (current && !canVerifyEmail(current)) {
        return { status: "exists" } as const;
      }
      if (current?.id !== before?.id || current?.password !== before?.password) {
        return null;
      }

      const data = {
        password: passwordHash,
        name,
        authProvider: "LOCAL",
      } as const;
      const account = current
        ? { ...current, password: passwordHash }
        : await tx.user.create({ data: { ...data, email, isActive: false } });

      const code = await requestCode(tx, account);
      // Without a new code, another password must not replace the current one.
      if (code.status !== "issued" && !samePassword) return code;

      if (current) await tx.user.update({ where: { id: current.id }, data });
      return { ...code, account };
    });
  } catch (error) {
    // Someone else created the same account first.
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      return null;
    }
    throw error;
  }
}

export async function POST(req: Request) {
  try {
    const body = await readTextFields(req, [
      "email",
      "password",
      "name",
      "locale",
    ]);
    if (body instanceof Response) return body;
    const { password, name, locale } = body;
    const email = normalizeEmail(body.email);
    if (!hasLocale(routing.locales, locale)) {
      return invalidRequest();
    }
    const problem = findProblem(body);
    if (problem) {
      return NextResponse.json({ error: problem }, { status: 400 });
    }
    const ageConsent = readAgeConsent(body.ageConfirmed, locale);
    if (!ageConsent) {
      return NextResponse.json(
        { error: "AGE_CONFIRMATION_REQUIRED" },
        { status: 400 }
      );
    }

    let result = null;
    for (let attempt = 0; attempt < 3 && !result; attempt++) {
      result = await saveRegistration({ email, password, name });
    }
    if (!result) throw new Error("REGISTRATION_CHANGED_REPEATEDLY");

    if (result.status === "exists") {
      return NextResponse.json({ error: "USER_EXISTS" }, { status: 400 });
    }
    if (result.status === "limited") {
      return NextResponse.json({ error: result.error }, { status: 429 });
    }
    if (!("account" in result)) {
      return NextResponse.json({ error: "existing_otp" }, { status: 429 });
    }

    if (result.status === "issued") {
      await sendVerificationEmail(email, result.code, locale);
    }

    const res = NextResponse.json(
      result.status === "issued"
        ? {
            success: true,
            toast: "new_otp",
            message: "Verification code sent to email",
          }
        : {
            success: true,
            toast: "existing_otp",
            message: "Verification code already sent",
          }
    );
    // It becomes an acceptance only once the email is verified.
    await rememberRegistration(res, result.account, ageConsent);
    return res;
  } catch (err) {
    logError("REGISTER_ERROR", err);
    return NextResponse.json({ error: "SERVER_ERROR" }, { status: 500 });
  }
}
