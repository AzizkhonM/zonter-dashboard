import { vi } from "vitest";

type CookieOptions = {
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: string;
  path?: string;
};

/** Stands in for next/headers cookies(). */
export const cookieJar = {
  values: new Map<string, { value: string; options?: CookieOptions }>(),
  get(name: string) {
    const entry = this.values.get(name);
    return entry && { name, value: entry.value };
  },
  set(name: string, value: string, options?: CookieOptions) {
    this.values.set(name, { value, options });
  },
};

/** Stands in for Gmail. */
export const sendMail = vi.fn<
  (mail: { to: string; subject: string; html: string }) => Promise<void>
>();

/** Stands in for every outgoing HTTP request. Only Telegram is expected. */
export const fetchDouble =
  vi.fn<(input: string, init?: RequestInit) => Promise<Response>>();

const afterTasks: (() => unknown)[] = [];

/** Stands in for after() from next/server: the work waits for the test. */
export const afterDouble = vi.fn<(task: () => unknown) => void>();

/** Runs what Next.js would run once the response has been sent. */
export async function runAfterResponse() {
  for (const task of afterTasks.splice(0)) await task();
}

export function resetDoubles() {
  afterTasks.length = 0;
  afterDouble.mockReset().mockImplementation((task) => {
    afterTasks.push(task);
  });
  cookieJar.values.clear();
  sendMail.mockReset().mockResolvedValue(undefined);
  fetchDouble.mockReset().mockImplementation(async (input) => {
    if (!String(input).startsWith("https://api.telegram.org/")) {
      throw new Error("Unexpected outgoing request in tests.");
    }
    return Response.json({ ok: true });
  });
  vi.stubGlobal("fetch", fetchDouble);
}

export function telegramIsDown() {
  fetchDouble.mockRejectedValue(new TypeError("fetch failed"));
}

/** Telegram never answers. Only the request's own abort signal can end it. */
export function telegramHangs() {
  fetchDouble.mockImplementation(
    (_url, init) =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal;
        signal?.addEventListener("abort", () => reject(signal.reason));
      })
  );
}
