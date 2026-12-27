import { after } from "next/server";
import { MANUAL_TEST_MODE } from "@/lib/manual-test-mode";
import { logError } from "@/lib/safe-log";

const TIMEOUT_MS = 5000;

export async function sendTelegramMessage(message: string) {
  if (MANUAL_TEST_MODE) return;

  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;

  if (!token || !chatId) return;

  const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      chat_id: chatId,
      text: message,
      parse_mode: "HTML",
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  if (!response.ok) {
    throw Object.assign(new Error("TELEGRAM_REJECTED"), {
      code: `HTTP_${response.status}`,
    });
  }

  // Telegram can answer HTTP 200 with { ok: false }.
  const result = await response.json();
  if (result?.ok !== true) throw new Error("TELEGRAM_NOT_OK");
}

/** Sends after the response. Never throws, so it cannot break sign-in. */
export function notifyTelegram(message: string) {
  try {
    after(async () => {
      try {
        await sendTelegramMessage(message);
      } catch (error) {
        logError("TELEGRAM_NOTIFICATION_FAILED", error);
      }
    });
  } catch (error) {
    logError("TELEGRAM_NOTIFICATION_SCHEDULING_FAILED", error);
  }
}
