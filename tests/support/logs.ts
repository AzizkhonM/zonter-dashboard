import { inspect } from "node:util";
import { expect, vi } from "vitest";

const METHODS = ["log", "info", "warn", "error", "debug"] as const;

/** Records everything written with console, including nested error fields. */
export function captureLogs() {
  const lines: string[] = [];
  for (const method of METHODS) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      lines.push(
        args
          .map((arg) =>
            typeof arg === "string"
              ? arg
              : inspect(arg, { depth: null, showHidden: true })
          )
          .join(" ")
      );
    });
  }
  return {
    lines,
    text: () => lines.join("\n"),
    /** Next.js logs errors that a route does not catch, so record them too. */
    async run(request: () => Promise<Response | void>) {
      try {
        return await request();
      } catch (error) {
        lines.push(inspect(error, { depth: null, showHidden: true }));
      }
    },
  };
}

export function expectNoneOf(text: string, secrets: Record<string, string>) {
  for (const [name, secret] of Object.entries(secrets)) {
    expect(secret, `${name} is empty`).not.toBe("");
    expect(text.includes(secret), `${name} was logged`).toBe(false);
  }
}
