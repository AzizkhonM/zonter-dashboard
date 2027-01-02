/**
 * Local manual testing only. With MANUAL_TEST_MODE=1 the app never creates a
 * Gmail or R2 client and never calls Telegram.
 *
 * Without the flag this file does nothing. With it, the app must be using the
 * disposable local database; any other combination is refused, so the flag can
 * never quietly switch off email in production.
 */
const MANUAL_TEST_DATABASE =
  "postgresql://zonter_manual@127.0.0.1:55433/zonter_manual";

function readFlag(): boolean {
  const flag = process.env.MANUAL_TEST_MODE;
  if (flag === undefined) return false;

  if (flag !== "1" || process.env.DATABASE_URL !== MANUAL_TEST_DATABASE) {
    throw new Error("MANUAL_TEST_MODE_REFUSED");
  }

  return true;
}

export const MANUAL_TEST_MODE = readFlag();
