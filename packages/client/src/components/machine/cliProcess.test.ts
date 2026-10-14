import { describe, expect, it } from "vitest";
import { describeCliProcess } from "./cliProcess.js";

describe("describing a CLI process for the update dialog", () => {
  it("names Claude's native install by command and release, not by its versioned file name", () => {
    expect(describeCliProcess({ pid: 2008, executable: "/Users/ada/.local/share/claude/versions/2.1.280" }, "claude")).toEqual({
      pid: 2008, name: "claude", version: "2.1.280", folder: "/Users/ada/.local/share/claude/versions",
      executable: "/Users/ada/.local/share/claude/versions/2.1.280",
    });
  });

  it("reads Codex's release folder, and names its helpers by file", () => {
    const path = "/Users/ada/.codex/packages/app-server-daemon/releases/0.162.1-aarch64-apple-darwin/bin/codex-code-mode-host";
    expect(describeCliProcess({ pid: 2410, executable: path }, "codex")).toMatchObject({
      name: "codex-code-mode-host", version: "0.162.1", folder: path.slice(0, path.lastIndexOf("/")),
    });
  });

  it("carries the directory the process works in when the daemon read one", () => {
    expect(describeCliProcess({ pid: 3, executable: "/usr/local/bin/claude", cwd: "/Users/ada/src/atlas" }, "claude").cwd).toBe("/Users/ada/src/atlas");
    expect(describeCliProcess({ pid: 3, executable: "/usr/local/bin/claude" }, "claude")).not.toHaveProperty("cwd");
  });

  it("falls back to the file name, without .exe, and claims no version it cannot read", () => {
    const row = describeCliProcess({ pid: 7, executable: String.raw`C:\Users\ada\AppData\Roaming\npm\codex.exe` }, "codex");
    expect(row).toMatchObject({ name: "codex", folder: String.raw`C:\Users\ada\AppData\Roaming\npm` });
    expect(row).not.toHaveProperty("version");
  });

  it("keeps a pre-release and drops only the platform suffix", () => {
    const path = "/Users/ada/.codex/packages/standalone/releases/0.163.0-beta.1-aarch64-apple-darwin/bin/codex";
    expect(describeCliProcess({ pid: 1, executable: path }, "codex").version).toBe("0.163.0-beta.1");
    const linux = "/home/ada/.codex/packages/standalone/releases/0.162.1-x86_64-unknown-linux-musl/bin/codex";
    expect(describeCliProcess({ pid: 1, executable: linux }, "codex").version).toBe("0.162.1");
  });

  it("does not read a version from a releases folder that is not the CLI's own", () => {
    const npm = "/srv/app/releases/1.2.3/node_modules/@openai/codex/bin/codex";
    expect(describeCliProcess({ pid: 1, executable: npm }, "codex")).not.toHaveProperty("version");
  });
});
