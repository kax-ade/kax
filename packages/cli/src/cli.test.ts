import { describe, it, expect } from "vitest";
import { parseCliArgs, main, type CliIo } from "./cli.js";
import { AsyncEventQueue } from "@cadre/adapter";
import type { ClientSocket } from "@cadre/transport";

describe("parseCliArgs", () => {
  it("parses up with default and explicit port", () => {
    expect(parseCliArgs(["up"])).toEqual({ cmd: "up", port: 7878 });
    expect(parseCliArgs(["up", "--port", "9000"])).toEqual({ cmd: "up", port: 9000 });
  });

  it("parses spawn with defaults and flags", () => {
    const parsed = parseCliArgs(["spawn", "--vendor", "codex", "--adapter", "codex-sdk", "--permissions", "allow", "--url", "ws://h:1"]);
    expect(parsed).toEqual({ cmd: "spawn", vendor: "codex", cwd: process.cwd(), adapterId: "codex-sdk", url: "ws://h:1", permissions: "allow" });
  });

  it("errors on missing/invalid vendor and unknown command", () => {
    expect(parseCliArgs(["spawn"]).cmd).toBe("error");
    expect(parseCliArgs(["spawn", "--vendor", "gemini"]).cmd).toBe("error");
    expect(parseCliArgs(["spawn", "--vendor", "claude", "--permissions", "maybe"]).cmd).toBe("error");
    expect(parseCliArgs(["frobnicate"]).cmd).toBe("error");
  });
});

describe("main", () => {
  it("returns exit code 2 and prints usage on a parse error", async () => {
    const errs: string[] = [];
    const io: CliIo = {
      stdout: () => {}, stderr: (l) => errs.push(l), input: new AsyncEventQueue<string>(),
      userId: "u", waitForShutdown: () => Promise.resolve(),
    };
    const code = await main(["nope"], io);
    expect(code).toBe(2);
    expect(errs.join("\n")).toMatch(/usage/i);
  });

  it("returns exit code 1 and writes error to stderr when connect is refused", async () => {
    const errs: string[] = [];
    const input = new AsyncEventQueue<string>();
    input.close();
    // Fake socket that immediately fires an error event then a close event,
    // simulating a connection-refused scenario without relying on the OS.
    const socketFactory = (_url: string): ClientSocket => {
      const listeners: Record<string, ((ev: { data?: unknown }) => void)[]> = {};
      const socket: ClientSocket = {
        send() {},
        close() {
          setTimeout(() => {
            for (const l of listeners["close"] ?? []) l({});
          }, 0);
        },
        addEventListener(type, listener) {
          (listeners[type] ??= []).push(listener as (ev: { data?: unknown }) => void);
          if (type === "error") {
            setTimeout(() => listener({}), 0);
          }
        },
      };
      return socket;
    };
    const io: CliIo = {
      stdout: () => {},
      stderr: (l) => errs.push(l),
      input,
      userId: "u",
      waitForShutdown: () => Promise.resolve(),
      socketFactory,
    };
    const code = await main(["spawn", "--vendor", "claude", "--url", "ws://127.0.0.1:9"], io);
    expect(code).toBe(1);
    expect(errs.join("\n")).toMatch(/error/i);
  }, 10000);
});
