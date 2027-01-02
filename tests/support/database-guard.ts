/**
 * The only database the tests may ever use. Every connection goes through
 * assertTestDatabaseUrl(), which allows this exact target and nothing else.
 */
export const TEST_DATABASE = {
  host: "127.0.0.1",
  port: "55432",
  name: "zonter_test",
  user: "zonter_test",
} as const;

export function assertTestDatabaseUrl(value: string | undefined): string {
  // Messages never include the URL, because it may contain a password.
  const refuse = (reason: string): never => {
    throw new Error(`Refusing to run tests: ${reason}.`);
  };

  if (!value) return refuse("no test database URL was provided");

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return refuse("the test database URL is not valid");
  }

  if (url.protocol !== "postgresql:") return refuse("unexpected protocol");
  if (url.hostname !== TEST_DATABASE.host) return refuse("host is not local");
  if (url.port !== TEST_DATABASE.port) return refuse("unexpected port");
  if (url.pathname !== `/${TEST_DATABASE.name}`)
    return refuse("unexpected database name");
  if (url.username !== TEST_DATABASE.user) return refuse("unexpected user");
  // Options such as ?host= could silently redirect the connection.
  if (url.search || url.hash) return refuse("URL options are not allowed");

  return value;
}
