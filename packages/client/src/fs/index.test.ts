import { describe, it, expect } from "vitest";
import { createFileSystem, RemoteUnsupportedError } from "./index.js";
import type { SessionSummary } from "@cadre/protocol";
import type { Platform } from "../platform/types.js";

function session(machineId: string): SessionSummary {
  return { sessionId: "s-1", machineId, vendor: "claude", cwd: "/home/u/proj", name: "proj", status: "running", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, class: "app-managed" };
}

const testPlatform: Platform = {
  kind: "tauri",
  hasLocalDaemon: true,
  localDaemon: null,
  async getAppVersion() {
    return "test";
  },
  themeReader() {
    return null;
  },
  async exportTheme() {},
  async createLocalFileSystem() {
    return {
      readDir: async () => [],
      readFile: async () => "",
      writeFile: async () => {},
      stat: async () => ({ size: 0, isDir: false }),
      mkdir: async () => {},
      delete: async () => {},
      rename: async () => {},
    };
  },
  openExternal() {},
};

describe("createFileSystem", () => {
  it("returns a FileSystem for a local session", async () => {
    const fs = await createFileSystem(session("local"), "local", testPlatform);
    expect(typeof fs.readDir).toBe("function");
    expect(typeof fs.readFile).toBe("function");
    expect(typeof fs.writeFile).toBe("function");
  });

  it("throws RemoteUnsupportedError for a non-local session (v1)", async () => {
    await expect(createFileSystem(session("vm-7"), "local", testPlatform)).rejects.toThrow(RemoteUnsupportedError);
  });
});
