import { describe, it, expect } from "vitest";
import { createDaemonFileSystem, createDaemonFsClient, DaemonUnavailableError } from "./index.js";
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";

/** The smallest wire that answers: every command gets its `*.result`, with no content. */
function wire(status: () => string = () => "connected") {
  const sent: ClientCommandMsg[] = [];
  let handler: ((event: DaemonEventMsg) => void) | undefined;
  return {
    sent,
    send(command: ClientCommandMsg) {
      sent.push(command);
    },
    onEvent(fn: (event: DaemonEventMsg) => void) {
      handler = fn;
      return () => {
        handler = undefined;
      };
    },
    onBinary() {
      return () => {};
    },
    status,
    emit(event: DaemonEventMsg) {
      handler?.(event);
    },
  };
}

describe("the filesystem seam", () => {
  it("serves the local machine through the daemon, exactly like any other machine", async () => {
    const w = wire();
    const fs = createDaemonFileSystem(createDaemonFsClient(w), "local");
    const listing = fs.readDir("/home/u");
    const command = w.sent[0] as { type: string; machineId: string; path: string; requestId: string };
    expect(command.type).toBe("fs.listDir");
    expect(command.machineId).toBe("local");
    w.emit({
      type: "fs.listDir.result",
      requestId: command.requestId,
      machineId: "local",
      path: "/home/u",
      parent: "/home",
      entries: [{ name: "a.ts", path: "/home/u/a.ts", isDir: false, size: 12, mtime: 5 }],
    });
    await expect(listing).resolves.toEqual([
      { name: "a.ts", path: "/home/u/a.ts", isDir: false, size: 12, mtime: 5 },
    ]);
  });

  it("reports a disconnected daemon as unavailable rather than as a missing file", async () => {
    const fs = createDaemonFileSystem(createDaemonFsClient(wire(() => "disconnected")), "local");
    await expect(fs.readDir("/home/u")).rejects.toBeInstanceOf(DaemonUnavailableError);
    await expect(fs.stat("/home/u/a.ts")).rejects.toThrow(/not connected/i);
  });
});
