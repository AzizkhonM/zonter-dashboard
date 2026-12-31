import { Prisma } from "@prisma/client";

const UNAVAILABLE = new Set(["P1001", "P1002", "P1008", "P1017", "P2024", "P2037"]);

// PostgreSQL is stopping, has crashed or is still starting. Prisma has no code of
// its own for this and only quotes the one of PostgreSQL. Quotes inside other
// values are escaped there, so submitted text cannot look like this.
const SHUTDOWN = /PostgresError \{ code: "57P0[123]"/;

/**
 * True if the database could not be used: it could not be reached, did not
 * answer, or Prisma could not start working with it.
 *
 * The connection can break after a change was saved but before the answer
 * arrives. For a change, true therefore means "unknown", not "nothing was saved":
 * never repeat the change automatically and never undo what belongs to it.
 */
export const isDatabaseUnavailable = (error: unknown) =>
  // Prisma could not initialize. Often this is a failed first connection, but it
  // can also be wrong credentials, a missing DATABASE_URL or a query engine that
  // does not start. The code is often missing, so these cannot be told apart
  // reliably. No query can run in any of these cases, so all of them count.
  // Waiting does not fix a wrong configuration: the log shows the error type.
  error instanceof Prisma.PrismaClientInitializationError ||
  (error instanceof Prisma.PrismaClientKnownRequestError && UNAVAILABLE.has(error.code)) ||
  (error instanceof Prisma.PrismaClientUnknownRequestError && SHUTDOWN.test(error.message));

/** The answer of an API route to an error that it does not handle itself. */
export const unexpectedError = (error: unknown) =>
  isDatabaseUnavailable(error)
    ? ({ error: "SERVICE_UNAVAILABLE", status: 503 } as const)
    : ({ error: "SERVER_ERROR", status: 500 } as const);
