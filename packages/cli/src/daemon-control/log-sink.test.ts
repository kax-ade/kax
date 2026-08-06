import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readDaemonErrorFile } from "./error-file.js";
import { FileLogSink, type FileLogSinkOptions } from "./log-sink.js";
import { logPath } from "./paths.js";

const open: FileLogSink[] = [];

afterEach(() => {
  while (open.length > 0) open.pop()?.close();
});

function tempStateDir(): string {
  return mkdtempSync(join(tmpdir(), "cadre-log-"));
}

function sinkFor(stateDir: string, over: Partial<FileLogSinkOptions> = {}): FileLogSink {
  const sink = FileLogSink.open({ stateDir, mirrorToConsole: false, ...over });
  open.push(sink);
  return sink;
}

function lines(stateDir: string): string[] {
  return readFileSync(logPath(stateDir), "utf8").split("\n").filter((line) => line.length > 0);
}

describe("FileLogSink", () => {
  it("writes one ISO8601 <LEVEL> <scope> <message> line per record", () => {
    const stateDir = tempStateDir();
    const sink = sinkFor(stateDir);

    sink.write("INFO", "cadred", "listening on ws://127.0.0.1:7878");

    const [line] = lines(stateDir);
    expect(line).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z INFO cadred listening on ws:\/\/127\.0\.0\.1:7878$/);
    if (process.platform !== "win32") {
      expect(statSync(logPath(stateDir)).mode & 0o777).toBe(0o600);
    }
  });

  it("indents stack frames so every log line stays parseable", () => {
    const stateDir = tempStateDir();
    const sink = sinkFor(stateDir);

    sink.write("ERROR", "cadred", "boom\n    at somewhere.ts:1:1\n    at elsewhere.ts:2:2");

    const written = lines(stateDir);
    expect(written).toHaveLength(3);
    expect(written[0]).toContain("ERROR cadred boom");
    expect(written[1]).toMatch(/^ {2}at somewhere/);
    expect(written[2]).toMatch(/^ {2}at elsewhere/);
  });

  it("writes a start banner carrying daemon.info, minus the token", () => {
    const stateDir = tempStateDir();
    const sink = sinkFor(stateDir);

    sink.banner({ pid: 4216, port: 7878, nonce: "abc", token: "SECRET" });

    const written = lines(stateDir);
    expect(written).toHaveLength(1);
    expect(written[0]).toContain("=== start ===");
    expect(written[0]).toContain("\"pid\":4216");
    expect(written[0]).not.toContain("SECRET");
  });

  it("routes console output through the sink and restores it on close", () => {
    const stateDir = tempStateDir();
    const sink = sinkFor(stateDir);
    const original = console.error;

    sink.patchConsole();
    expect(console.error).not.toBe(original);
    console.error("[cadred] relay forwarder abc failed: nope");
    console.log("plain message");
    sink.close();

    expect(console.error).toBe(original);
    const written = lines(stateDir);
    expect(written.some((line) => /ERROR cadred relay forwarder abc failed: nope$/.test(line))).toBe(true);
    expect(written.some((line) => /INFO daemon plain message$/.test(line))).toBe(true);
  });

  it("rotates at the size threshold and keeps a bounded generation chain", () => {
    const stateDir = tempStateDir();
    const sink = sinkFor(stateDir, { maxBytes: 200, generations: 2 });

    for (let i = 0; i < 40; i += 1) sink.write("INFO", "cadred", `message ${i} ${"x".repeat(40)}`);

    expect(existsSync(logPath(stateDir))).toBe(true);
    expect(existsSync(`${logPath(stateDir)}.1`)).toBe(true);
    expect(existsSync(`${logPath(stateDir)}.2`)).toBe(true);
    expect(existsSync(`${logPath(stateDir)}.3`)).toBe(false);
    // The newest generation is the live file; .1 is newer than .2.
    expect(readFileSync(logPath(stateDir), "utf8")).toContain("message 39");
    expect(readFileSync(`${logPath(stateDir)}.2`, "utf8")).not.toContain("message 39");
  });

  it("turns an uncaughtException into a FATAL line and a daemon.error.json", () => {
    const stateDir = tempStateDir();
    const exits: number[] = [];
    const sink = sinkFor(stateDir, { exit: (code) => exits.push(code) });
    sink.installFatalHandlers();

    // Invoke the handler the sink registered rather than emitting the event, which would also wake
    // vitest's own uncaughtException reporter and fail the run.
    const handler = process.listeners("uncaughtException").at(-1) as (err: Error) => void;
    handler(new Error("kaboom"));

    expect(exits).toEqual([1]);
    const written = lines(stateDir);
    expect(written.some((line) => line.includes("FATAL daemon uncaughtException: kaboom"))).toBe(true);
    expect(written.some((line) => line.trimStart().startsWith("at "))).toBe(true);
    const recorded = readDaemonErrorFile(stateDir);
    expect(recorded).toMatchObject({ kind: "crash-on-start", exitCode: 1 });
    expect(recorded?.message).toContain("kaboom");
    expect(recorded?.logTail.at(-1)).toBeTypeOf("string");
  });

  it("reports an unhandledRejection the same way", () => {
    const stateDir = tempStateDir();
    const exits: number[] = [];
    const sink = sinkFor(stateDir, { exit: (code) => exits.push(code) });
    sink.installFatalHandlers();

    const handler = process.listeners("unhandledRejection").at(-1) as (reason: unknown) => void;
    handler(new Error("nope"));

    expect(exits).toEqual([1]);
    expect(lines(stateDir).some((line) => line.includes("FATAL daemon unhandledRejection: nope"))).toBe(true);
  });

  it("removes its fatal handlers on close", () => {
    const stateDir = tempStateDir();
    const before = process.listenerCount("uncaughtException");
    const sink = sinkFor(stateDir, { exit: () => {} });

    sink.installFatalHandlers();
    expect(process.listenerCount("uncaughtException")).toBe(before + 1);
    sink.close();

    expect(process.listenerCount("uncaughtException")).toBe(before);
  });

  it("tails the last n lines", () => {
    const stateDir = tempStateDir();
    const sink = sinkFor(stateDir);

    for (let i = 0; i < 30; i += 1) sink.write("INFO", "cadred", `line ${i}`);

    const tail = sink.tail(5);
    expect(tail).toHaveLength(5);
    expect(tail[4]).toContain("line 29");
  });
});
