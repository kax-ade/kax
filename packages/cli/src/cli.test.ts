import { describe, it, expect } from "vitest";
import { hostname } from "node:os";
import { parseCliArgs, main, type CliIo } from "./cli.js";
import { AsyncEventQueue } from "@cadre/adapter";

describe("parseCliArgs", () => {
  it("parses up with default and explicit port", () => {
    expect(parseCliArgs(["up"])).toEqual({ cmd: "up", port: 7878 });
    expect(parseCliArgs(["up", "--port", "9000"])).toEqual({ cmd: "up", port: 9000 });
  });

  it("parses spawn with defaults and flags", () => {
    const parsed = parseCliArgs(["spawn", "--vendor", "codex", "--adapter", "codex-sdk", "--permissions", "allow", "--url", "ws://h:1"]);
    expect(parsed).toEqual({ cmd: "spawn", vendor: "codex", cwd: process.cwd(), adapterId: "codex-sdk", url: "ws://h:1", permissions: "allow", lock: false, relayOnly: false });
  });

  it("parses --relay-only for relay-mode spawns", () => {
    const parsed = parseCliArgs(["spawn", "--vendor", "claude", "--machine", "m-1", "--relay-only"]);
    expect(parsed).toMatchObject({ cmd: "spawn", machine: "m-1", relayOnly: true });
    expect(parseCliArgs(["spawn", "--vendor", "claude"])).toMatchObject({ cmd: "spawn", relayOnly: false });
  });

  it("errors on missing/invalid vendor and unknown command", () => {
    expect(parseCliArgs(["spawn"]).cmd).toBe("error");
    expect(parseCliArgs(["spawn", "--vendor", "gemini"]).cmd).toBe("error");
    expect(parseCliArgs(["spawn", "--vendor", "claude", "--permissions", "maybe"]).cmd).toBe("error");
    expect(parseCliArgs(["frobnicate"]).cmd).toBe("error");
  });

  it("parses users", () => {
    expect(parseCliArgs(["users"])).toEqual({ cmd: "users" });
  });

  it("parses share with default and explicit role", () => {
    expect(parseCliArgs(["share", "m-1", "u-2"])).toEqual({ cmd: "share", machineId: "m-1", userId: "u-2", role: "collaborator" });
    expect(parseCliArgs(["share", "m-1", "u-2", "--role", "observer"])).toEqual({ cmd: "share", machineId: "m-1", userId: "u-2", role: "observer" });
    expect(parseCliArgs(["share", "m-1"])).toMatchObject({ cmd: "error" });
    expect(parseCliArgs(["share", "m-1", "u-2", "--role", "owner"])).toMatchObject({ cmd: "error" });
  });

  it("parses ps with optional relay url", () => {
    expect(parseCliArgs(["ps"])).toEqual({ cmd: "ps" });
    expect(parseCliArgs(["ps", "--url", "http://relay.test"])).toEqual({ cmd: "ps", url: "http://relay.test" });
  });

  it("parses attach with options and errors without a session id", () => {
    expect(parseCliArgs([
      "attach", "s-1",
      "--url", "http://relay.test",
      "--permissions", "deny",
      "--relay-only",
      "--name", "Alice",
    ])).toEqual({
      cmd: "attach",
      sessionId: "s-1",
      url: "http://relay.test",
      permissions: "deny",
      relayOnly: true,
      name: "Alice",
    });
    expect(parseCliArgs(["attach", "s-1"])).toEqual({ cmd: "attach", sessionId: "s-1", permissions: "prompt", relayOnly: false });
    expect(parseCliArgs(["attach"])).toMatchObject({ cmd: "error" });
    expect(parseCliArgs(["attach", "s-1", "--permissions", "maybe"])).toMatchObject({ cmd: "error" });
  });

  it("parses login with an auth key", () => {
    expect(parseCliArgs(["login", "http://relay.test", "--key", "K1"])).toEqual({
      cmd: "login-key",
      url: "http://relay.test",
      authKey: "K1",
      name: hostname(),
    });
  });

  it("parses login without a code as browser device login", () => {
    expect(parseCliArgs(["login", "http://x"])).toEqual({
      cmd: "login-device",
      url: "http://x",
      name: hostname(),
    });
  });
});

describe("main", () => {
  it("returns exit code 2 and prints usage on a parse error", async () => {
    const errs: string[] = [];
    const io: CliIo = {
      stdout: () => {}, stderr: (l) => errs.push(l), input: new AsyncEventQueue<string>(),
      userId: "u", name: "cli", waitForShutdown: () => Promise.resolve(),
    };
    const code = await main(["nope"], io);
    expect(code).toBe(2);
    expect(errs.join("\n")).toMatch(/usage/i);
  });

  it("returns exit code 1 and writes error to stderr when connect is refused", async () => {
    const errs: string[] = [];
    const input = new AsyncEventQueue<string>();
    input.close();
    const io: CliIo = {
      stdout: () => {},
      stderr: (l) => errs.push(l),
      input,
      userId: "u",
      name: "cli",
      waitForShutdown: () => Promise.resolve(),
    };
    // Port 9 is the discard port — connections to it are refused immediately by the OS.
    // With Fix A in place, connect() rejects on the error event and the finally's
    // close() resolves immediately (readyState CLOSED), so main returns 1 without hanging.
    const code = await main(["spawn", "--vendor", "claude", "--url", "ws://127.0.0.1:9"], io);
    expect(code).toBe(1);
    expect(errs.join("\n")).toMatch(/error/i);
  }, 10000);
});
