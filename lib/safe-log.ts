/**
 * Safe error logging for server code, including middleware.
 *
 * Error objects must never be logged directly. Their messages and extra fields
 * can contain request bodies (passwords, codes), session data, email addresses
 * or API tokens. Only the short, fixed identifiers below are logged.
 */
type SafeError = {
  name: string;
  code?: string;
  at?: string;
  cause?: Omit<SafeError, "cause">;
};

const NAME = /^[A-Za-z][A-Za-z0-9]{0,63}$/;
// Auth.js error types, such as "CallbackRouteError". Builds shorten class names,
// but not these.
const TYPE = /^[A-Z][A-Za-z]{2,63}$/;
// Letters first, so a numeric verification code can never match.
const CODE = /^[A-Z][A-Z0-9_]{1,63}$/;
// Our own constants, such as "REQUEST_NOT_FOUND".
const CONSTANT = /^[A-Z]+(_[A-Z]+)+$/;
const FRAME = /^\s+at .+:\d+:\d+\)?$/;

function describe(error: unknown): Omit<SafeError, "cause"> {
  if (!(error instanceof Error)) return { name: "NonError" };

  const { code, errorCode, type } = error as {
    code?: unknown;
    errorCode?: unknown;
    type?: unknown;
  };
  const safeCode = [code, errorCode].find(
    (value): value is string => typeof value === "string" && CODE.test(value)
  );

  // The message comes first in a stack trace, so remove it before reading the
  // location. If it cannot be found, leave the location out.
  const stack = error.stack ?? "";
  const start = stack.indexOf(error.message);
  const at =
    start === -1
      ? undefined
      : stack
          .slice(start + error.message.length)
          .split("\n")
          .find((line) => FRAME.test(line))
          ?.trim();

  const name = NAME.test(error.name) ? error.name : "Error";

  return {
    name: typeof type === "string" && TYPE.test(type) ? type : name,
    code: safeCode ?? (CONSTANT.test(error.message) ? error.message : undefined),
    at,
  };
}

export function describeError(error: unknown): SafeError {
  const raw = error instanceof Error ? error.cause : undefined;
  // Auth.js wraps the original error as { err }.
  const cause = (raw as { err?: unknown } | undefined)?.err ?? raw;

  return {
    ...describe(error),
    cause: cause instanceof Error ? describe(cause) : undefined,
  };
}

export function logError(event: string, error: unknown) {
  console.error(event, JSON.stringify(describeError(error)));
}

/**
 * For routes that let unexpected errors reach Next.js, which logs them in full.
 * The request still fails with the same 500 response, but the logged error no
 * longer contains the original message.
 */
export function withSafeErrors<Args extends unknown[]>(
  event: string,
  handler: (...args: Args) => Promise<Response>
) {
  return async (...args: Args) => {
    try {
      return await handler(...args);
    } catch (error) {
      throw new Error(`${event} ${JSON.stringify(describeError(error))}`);
    }
  };
}
