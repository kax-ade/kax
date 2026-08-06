import { describe, expect, it } from "vitest";
import { SHUTDOWN_SIGNALS, waitForShutdown } from "./shutdown.js";

describe("waitForShutdown", () => {
  it("covers the signals a service manager and a terminal actually send", () => {
    expect(SHUTDOWN_SIGNALS).toEqual(["SIGINT", "SIGTERM", "SIGHUP"]);
  });

  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    it(`resolves on ${signal} and unregisters every handler`, async () => {
      const before = SHUTDOWN_SIGNALS.map((name) => process.listenerCount(name));

      const waited = waitForShutdown();
      expect(SHUTDOWN_SIGNALS.map((name) => process.listenerCount(name)))
        .toEqual(before.map((count) => count + 1));

      process.emit(signal);
      await expect(waited).resolves.toBe(signal);

      expect(SHUTDOWN_SIGNALS.map((name) => process.listenerCount(name))).toEqual(before);
    });
  }
});
