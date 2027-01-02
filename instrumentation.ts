/**
 * Next.js runs this once, before the server accepts requests. It checks the
 * manual test flag early and lets the test scripts confirm that this exact
 * process is in manual test mode. Without the flag it does nothing.
 */
export async function register() {
  // Written this way so the Edge build leaves out the Node.js-only code.
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { MANUAL_TEST_MODE } = await import("@/lib/manual-test-mode");

    if (MANUAL_TEST_MODE) {
      console.log(`MANUAL_TEST_MODE_ACTIVE pid ${process.pid}.`);
    }
  }
}
