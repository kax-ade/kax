import { describe, it, expect } from "vitest";
import type { SessionHost } from "@cadre/transport";
import { startDaemon } from "./daemon.js";

const fakeHost: SessionHost = { handle() {}, onEvent() { return () => {}; } };

describe("startDaemon", () => {
  it("starts a transport server on an OS-assigned port and stops cleanly", async () => {
    const handle = await startDaemon({ port: 0, host: fakeHost });
    expect(handle.port).toBeGreaterThan(0);
    await handle.stop();
  });
});
