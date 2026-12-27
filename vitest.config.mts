import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // Never let Vite read the project's .env files.
  envDir: false,
  resolve: {
    alias: { "@": fileURLToPath(new URL(".", import.meta.url)) },
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    globalSetup: ["tests/support/global-setup.ts"],
    setupFiles: ["tests/support/setup.ts"],
    // All files share one database, so they must not run at the same time.
    fileParallelism: false,
    // The routes log a lot; show it only when a test fails.
    silent: "passed-only",
    testTimeout: 15_000,
    hookTimeout: 60_000,
    server: { deps: { inline: ["next-intl", "next-auth"] } },
  },
});
