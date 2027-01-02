import nodemailer from "nodemailer";
import { MANUAL_TEST_MODE } from "@/lib/manual-test-mode";

type Mail = { from: string; to: string; subject: string; html: string };

const transporter = MANUAL_TEST_MODE
  ? null
  : nodemailer.createTransport({
      service: "gmail",
      auth: {
        user: process.env.GMAIL_USER,
        pass: process.env.GMAIL_APP_PASSWORD,
      },
    });

export async function sendMail(mail: Mail) {
  if (!transporter) throw new Error("MANUAL_TEST_EMAIL_DISABLED");

  await transporter.sendMail(mail);
}
