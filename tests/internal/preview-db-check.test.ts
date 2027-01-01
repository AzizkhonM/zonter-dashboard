import { Prisma } from "@prisma/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as route from "@/app/api/internal/preview-db-check/route";
import { prisma } from "@/lib/prisma";
import { captureLogs, expectNoneOf } from "../support/logs";

const HOST = "ep-jolly-night-b1lnmg2j-pooler.c-5.eu-central-1.aws.neon.tech";
const hidden = { user: "hidden-user", password: "hidden-password", name: "hidden-name" };
const secret = "test-only-preview-secret";
const cronSecret = "test-only-cron-secret";
const address = (host: string, end = "?sslmode=require&channel_binding=require") =>
  `postgresql://${hidden.user}:${hidden.password}@${host}/${hidden.name}${end}`;

// Nothing may reach a real server: every way to send a query is replaced. The
// addresses are only read by the route, because Prisma has connected already.
const queries = ["$queryRaw", "$queryRawUnsafe", "$executeRaw", "$executeRawUnsafe", "$transaction", "$connect"] as const;
const query = {} as Record<(typeof queries)[number], ReturnType<typeof vi.fn>>;
const request = vi.spyOn(prisma as unknown as { _request(): Promise<unknown> }, "_request");

beforeEach(() => {
  for (const name of queries) {
    query[name] = vi.spyOn(prisma, name as "$connect").mockResolvedValue([{ "?column?": 1 }] as never) as never;
  }
  request.mockClear();
  vi.stubEnv("VERCEL_ENV", "preview");
  vi.stubEnv("PREVIEW_DB_CHECK_SECRET", secret);
  vi.stubEnv("CRON_SECRET", cronSecret);
  vi.stubEnv("DATABASE_URL", address(HOST));
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const name of queries) query[name].mockRestore();
});

/** Calls the route and checks what must be true for every answer. */
async function check(authorization: string | null = `Bearer ${secret}`) {
  const logs = captureLogs();
  const response = await route.GET(
    new Request("http://localhost:3000/api/internal/preview-db-check", {
      headers: authorization === null ? {} : { authorization },
    })
  );
  const text = await response.text();
  expect(response.headers.get("cache-control")).toBe("no-store");
  expectNoneOf(text + logs.text() + JSON.stringify([...response.headers]), {
    ...hidden,
    secret,
    cronSecret,
    host: HOST,
    domain: "neon.tech",
  });
  return { status: response.status, body: JSON.parse(text), logs: logs.text() };
}

function expectNoQuery() {
  for (const name of queries) expect(query[name], name).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
}

it.each([undefined, "", "production", "development", "Preview", "preview "])(
  "does not exist when VERCEL_ENV is %j, even with the secret",
  async (environment) => {
    vi.stubEnv("VERCEL_ENV", environment);
    expect(await check()).toMatchObject({ status: 404, body: { error: "NOT_FOUND" } });
    expect(await check(null)).toMatchObject({ status: 404, body: { error: "NOT_FOUND" } });
    expectNoQuery();
  }
);

it.each([null, "", "Bearer", "Bearer ", secret, `bearer ${secret}`, `Bearer ${secret}x`, `Bearer ${"x".repeat(secret.length)}`, `Bearer ${cronSecret}`])(
  "refuses the authorization %j",
  async (authorization) => {
    expect(await check(authorization)).toMatchObject({ status: 401, body: { error: "UNAUTHORIZED" } });
    expectNoQuery();
  }
);

it.each([undefined, ""])("refuses everybody when PREVIEW_DB_CHECK_SECRET is %j", async (value) => {
  vi.stubEnv("PREVIEW_DB_CHECK_SECRET", value);
  for (const authorization of [null, "Bearer ", "Bearer undefined", `Bearer ${cronSecret}`]) {
    expect((await check(authorization)).status).toBe(401);
  }
  expectNoQuery();
});

it.each([
  ["missing", undefined],
  ["empty", ""],
  ["not an address", "not-an-address"],
  ["without a host", "postgresql:///hidden-name"],
  ["of another kind", address(HOST).replace("postgresql:", "https:")],
  ["for another server", address("ep-other-database-pooler.c-5.eu-central-1.aws.neon.tech")],
  ["without the pooler", address(HOST.replace("-pooler", ""))],
  ["with the host at the start", address(`${HOST}.example.com`)],
  ["with the host at the end", address(`x${HOST}`)],
  ["with the host as the user", `postgresql://${HOST}:${hidden.password}@example.com/${hidden.name}`],
  ["with the host as the database", `postgresql://example.com/${HOST}`],
  ["with the host after a #", `postgresql://example.com#@${HOST}/${hidden.name}`],
  ["for another port", address(`${HOST}:5433`)],
  ["without parameters", address(HOST, "")],
  ["without sslmode", address(HOST, "?channel_binding=require")],
])("runs no query when DATABASE_URL is %s", async (_what, url) => {
  vi.stubEnv("DATABASE_URL", url);
  const { status, body } = await check();
  expect(status).toBe(200);
  expect(body).toEqual({ environment: "preview", target: "NOT_REHEARSAL" });
  expectNoQuery();
});

// Every parameter that Prisma 6.19 knows, those of other PostgreSQL tools that
// choose a server, and some that nobody knows.
const refusedParameters = [
  "host=example.com",
  "host=",
  `host=${HOST}`,
  "hostaddr=192.0.2.1",
  "options=endpoint%3Dep-other",
  "options=project%3Dep-other",
  "service=other",
  "servicefile=/tmp/other",
  "port=5433",
  "dbname=other",
  "user=other",
  "password=other",
  "target_session_attrs=any",
  "schema=other",
  "pgbouncer=true",
  "sslcert=other",
  "sslidentity=other",
  "sslpassword=other",
  "sslaccept=strict",
  "statement_cache_size=0",
  "connection_limit=1",
  "socket_timeout=1",
  "connect_timeout=1",
  "pool_timeout=1",
  "max_connection_lifetime=1",
  "max_idle_connection_lifetime=1",
  "application_name=other",
  "single_use_connections=true",
  "unknown=1",
  "__proto__=1",
  "constructor=1",
  // Encoded names
  "%68ost=example.com",
  "h%6Fst=example.com",
  "%2568ost=example.com",
  "o%70tions=endpoint%3Dep-other",
  "%73ervice=other",
  // Other letter cases and spaces
  "HOST=example.com",
  "Host=example.com",
  "HostAddr=192.0.2.1",
  "OPTIONS=endpoint%3Dep-other",
  "ServiceFile=/tmp/other",
  "+host=example.com",
  "host%20=example.com",
  // Duplicates, also of allowed names
  "host=example.com&host=example.org",
  "sslmode=require",
  "sslmode=disable",
  "channel_binding=require&channel_binding=require",
  "channel_binding=disable",
  // Without a name, a value or a separator that both sides agree on
  "",
  "host",
  "=1",
  ";host=example.com",
];
const allowed = "sslmode=require&channel_binding=require";

it.each(refusedParameters)("runs no query with the extra parameter %j", async (extra) => {
  for (const end of [`?${allowed}&${extra}`, `?${extra}&${allowed}`, `?${extra}`]) {
    if (end === "?sslmode=require") continue; // Alone, this one is allowed.
    vi.stubEnv("DATABASE_URL", address(HOST, end));
    expect((await check()).body, end).toEqual({ environment: "preview", target: "NOT_REHEARSAL" });
  }
  expectNoQuery();
});

it.each(["sslmode=disable", "sslmode=prefer", "sslmode=", "SSLMODE=require", "sslmode=REQUIRE", "ssl%6Dode=require"])(
  "runs no query with %j instead of sslmode=require",
  async (parameter) => {
    vi.stubEnv("DATABASE_URL", address(HOST, `?${parameter}&channel_binding=require`));
    expect((await check()).body.target).toBe("NOT_REHEARSAL");
    expectNoQuery();
  }
);

it.each([
  address(HOST, "?sslmode=require"),
  address(HOST, `?${allowed}`),
  address(HOST, "?channel_binding=require&sslmode=require"),
  address(`${HOST}:5432`),
  address(HOST).replace("postgresql:", "postgres:"),
])("accepts address %# of the kind that Neon writes", async (url) => {
  vi.stubEnv("DATABASE_URL", url);
  expect((await check()).body).toEqual({ environment: "preview", target: "REHEARSAL", connection: "OK" });
});

it("runs only SELECT 1 on the Rehearsal database", async () => {
  const { status, body, logs } = await check();
  expect(status).toBe(200);
  expect(body).toEqual({ environment: "preview", target: "REHEARSAL", connection: "OK" });
  expect(logs).toBe("");
  expect(query.$queryRaw.mock.calls).toEqual([[["SELECT 1"]]]);
  for (const name of queries.slice(1)) expect(query[name], name).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});

it("the query works with the app's real client", async () => {
  // This is the temporary test database. Only the address was replaced.
  query.$queryRaw.mockRestore();
  expect((await check()).body).toEqual({ environment: "preview", target: "REHEARSAL", connection: "OK" });
});

it("reports a failed connection without its details", async () => {
  query.$queryRaw.mockRejectedValue(
    new Prisma.PrismaClientInitializationError(`Can't reach ${address(HOST)}`, "6", "P1001")
  );
  const { status, body, logs } = await check();
  expect(status).toBe(200);
  expect(body).toEqual({ environment: "preview", target: "REHEARSAL", connection: "FAILED" });
  expect(logs).toContain("PREVIEW_DB_CHECK_FAILED");
});

it("can only be read", () => {
  expect(Object.keys(route)).toEqual(["GET"]);
});
