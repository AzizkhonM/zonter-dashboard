import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestProject } from "vitest/node";
import { assertTestDatabaseUrl, TEST_DATABASE } from "./database-guard";

declare module "vitest" {
  export interface ProvidedContext {
    testDatabase: { url: string; dataDirectory: string };
  }
}

const BIN =
  process.env.ZONTER_TEST_PG_BIN ?? "C:/Program Files/PostgreSQL/18/bin";
const MIGRATIONS = path.resolve("prisma/migrations");

function portInUse(): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(Number(TEST_DATABASE.port), TEST_DATABASE.host);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

/**
 * Starts a brand-new PostgreSQL server for this test run and deletes it
 * afterwards. It does not use the installed PostgreSQL services, .env, or the
 * Prisma CLI (which would read .env).
 */
export default async function setup(project: TestProject) {
  const suffix = process.platform === "win32" ? ".exe" : "";
  const bin = (name: string) => path.join(BIN, name + suffix);

  if (!existsSync(bin("initdb"))) {
    throw new Error(
      `PostgreSQL tools not found in "${BIN}". Set ZONTER_TEST_PG_BIN to a PostgreSQL bin folder.`
    );
  }

  if (await portInUse()) {
    throw new Error(
      `Port ${TEST_DATABASE.port} is already in use. Another test run may be active; refusing to use an unknown server.`
    );
  }

  // Created here, so it is safe to delete at the end.
  const root = mkdtempSync(path.join(tmpdir(), "zonter-test-pg-"));
  const data = path.join(root, "data");
  const password = randomBytes(24).toString("hex");

  // Drop inherited PG* and DATABASE_URL values: nothing may redirect the tools.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/^PG/i.test(key) && !/^DATABASE_URL/i.test(key)
    )
  ) as NodeJS.ProcessEnv;
  env.PGPASSWORD = password;

  const run = (name: string, args: string[]) =>
    // Output is ignored because the server would keep a pipe open on Windows.
    execFileSync(bin(name), args, { env, stdio: "ignore", timeout: 60_000 });

  let started = false;

  const cleanup = () => {
    if (started) run("pg_ctl", ["stop", "-D", data, "-m", "immediate", "-w"]);
    rmSync(root, { recursive: true, force: true, maxRetries: 10 });
  };

  try {
    const passwordFile = path.join(root, "password");
    writeFileSync(passwordFile, password);
    run("initdb", [
      "-D", data,
      "-U", TEST_DATABASE.user,
      "-A", "scram-sha-256",
      `--pwfile=${passwordFile}`,
      "-E", "UTF8",
      "--locale=C",
      "--no-sync",
    ]);

    started = true;
    run("pg_ctl", [
      "start",
      "-D", data,
      "-l", path.join(root, "server.log"),
      "-o",
      `-p ${TEST_DATABASE.port} -c listen_addresses=${TEST_DATABASE.host} -c fsync=off`,
      "-w",
    ]);

    const target = [
      "-h", TEST_DATABASE.host,
      "-p", TEST_DATABASE.port,
      "-U", TEST_DATABASE.user,
    ];
    run("createdb", [...target, TEST_DATABASE.name]);

    // The project's real migrations, in order, applied with psql.
    const files = readdirSync(MIGRATIONS, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(MIGRATIONS, entry.name, "migration.sql"))
      .sort();
    if (files.length === 0) throw new Error("No migrations found.");

    for (const file of files) {
      run("psql", [
        ...target,
        "-d", TEST_DATABASE.name,
        "-X",
        "-v", "ON_ERROR_STOP=1",
        "-f", file,
      ]);
    }

    const { host, port, name, user } = TEST_DATABASE;
    project.provide("testDatabase", {
      url: assertTestDatabaseUrl(
        `postgresql://${user}:${password}@${host}:${port}/${name}`
      ),
      dataDirectory: data,
    });
  } catch (error) {
    const log = path.join(root, "server.log");
    if (existsSync(log)) console.error(readFileSync(log, "utf8"));
    try {
      cleanup();
    } catch {
      // Keep the original error.
    }
    throw error;
  }

  return cleanup;
}
