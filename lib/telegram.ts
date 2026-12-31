import { after } from "next/server";
import { MANUAL_TEST_MODE } from "@/lib/manual-test-mode";
import { logError } from "@/lib/safe-log";

const TIMEOUT_MS = 5000;

/**
 * The only messages ZONTER sends to Telegram. They are fixed, so no caller can
 * add personal data. The details are in the admin area.
 */
const MESSAGES = {
  SUPPORT_REQUEST: "New support request received.",
  ORGANIZATION_APPLICATION: "New organization application received.",
} as const;

type TelegramEvent = keyof typeof MESSAGES;

export async function sendTelegramMessage(event: TelegramEvent) {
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
      text: MESSAGES[event],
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

/**
 * Sends after the response. Never throws, so it cannot undo or fail what was
 * saved. Call it only after the database has confirmed the save.
 */
export function notifyTelegram(event: TelegramEvent) {
  try {
    after(async () => {
      try {
        await sendTelegramMessage(event);
      } catch (error) {
        logError("TELEGRAM_NOTIFICATION_FAILED", error);
      }
    });
  } catch (error) {
    logError("TELEGRAM_NOTIFICATION_SCHEDULING_FAILED", error);
  }
}
