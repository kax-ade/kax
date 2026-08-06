import { existsSync, mkdtempSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { clearDaemonErrorFile, readDaemonErrorFile, writeDaemonErrorFile } from "./error-file.js";
import { errorPath } from "./paths.js";

function tempStateDir(): string {
  return mkdtempSync(join(tmpdir(), "cadre-err-"));
}

describe("daemon.error.json", () => {
  it("round-trips the one-shot record a detached child leaves behind", () => {
    const stateDir = tempStateDir();

    writeDaemonErrorFile(stateDir, {
      kind: "state-dir-locked",
      message: "a cadre daemon is already running",
      hint: "Stop it first",
      logTail: ["one", "two"],
    });

    const record = readDaemonErrorFile(stateDir);
    expect(record).toMatchObject({
      kind: "state-dir-locked",
      exitCode: 9,
      message: "a cadre daemon is already running",
      hint: "Stop it first",
      logTail: ["one", "two"],
    });
    expect(Date.parse(record?.at ?? "")).not.toBeNaN();
    if (process.platform !== "win32") {
      expect(statSync(errorPath(stateDir)).mode & 0o777).toBe(0o600);
    }
  });

  it("writes atomically, leaving no temp file behind", () => {
    const stateDir = tempStateDir();

    writeDaemonErrorFile(stateDir, { kind: "port-in-use", message: "busy", hint: "change the port", logTail: [] });

    expect(readdirSync(stateDir)).toEqual(["daemon.error.json"]);
  });

  it("is cleared on the next successful start", () => {
    const stateDir = tempStateDir();
    writeDaemonErrorFile(stateDir, { kind: "crash-on-start", message: "x", hint: "y", logTail: [] });

    clearDaemonErrorFile(stateDir);

    expect(existsSync(errorPath(stateDir))).toBe(false);
    expect(readDaemonErrorFile(stateDir)).toBeNull();
    // Clearing an already-clean state dir is not an error.
    expect(() => clearDaemonErrorFile(stateDir)).not.toThrow();
  });

  it("treats an unreadable record as absent rather than throwing", () => {
    const stateDir = tempStateDir();
    writeFileSync(errorPath(stateDir), "{ not json");

    expect(readDaemonErrorFile(stateDir)).toBeNull();
  });
});
