import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { format } from "node:util";
import { writeDaemonErrorFile } from "./error-file.js";
import { hintFor } from "./errors.js";
import { logPath } from "./paths.js";

/**
 * The daemon's own log file (bundled-daemon design §8).
 *
 * A detached daemon has no inheritable stdio — D5 forbids piping to the parent, because the parent
 * may die at any moment — so the daemon opens its own log instead. Writes are synchronous by
 * design: the fatal handlers below run while the process is on its way out, and a queued async
 * write would be lost exactly when it matters most.
 */
export type LogLevel = "DEBUG" | "INFO" | "WARN" | "ERROR" | "FATAL";

/** 5 MiB × 5 generations = a 25 MiB ceiling (§8.1). */
export const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
export const DEFAULT_GENERATIONS = 5;
/** How much of the log a failure report carries (§8.4). */
export const ERROR_LOG_TAIL_LINES = 20;

export interface FileLogSinkOptions {
  stateDir: string;
  /** Defaults to `<stateDir>/logs/daemon.log`. */
  path?: string;
  maxBytes?: number;
  generations?: number;
  /** Also write to the terminal, so `cadre up` in a shell behaves as it always has. */
  mirrorToConsole?: boolean;
  now?: () => Date;
  /** Test seam for the fatal path, which otherwise ends the process. */
  exit?: (code: number) => void;
}

type ConsoleMethod = "log" | "info" | "warn" | "error" | "debug";

const CONSOLE_LEVELS: Record<ConsoleMethod, LogLevel> = {
  log: "INFO",
  info: "INFO",
  warn: "WARN",
  error: "ERROR",
  debug: "DEBUG",
};

/** Existing messages already carry a `[cadred]`-style prefix; reuse it as the scope. */
const SCOPE_PREFIX_RE = /^\[([^\]\s]+)\]\s*/;

export class FileLogSink {
  private fd: number;
  private bytes: number;
  private readonly saved = new Map<ConsoleMethod, (...args: unknown[]) => void>();
  private fatalHandlers: { uncaught: (err: unknown) => void; rejection: (reason: unknown) => void } | undefined;
  private closed = false;

  private constructor(
    readonly path: string,
    private readonly options: Required<Pick<FileLogSinkOptions, "stateDir" | "maxBytes" | "generations" | "mirrorToConsole" | "now" | "exit">>,
  ) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.fd = openSync(path, "a", 0o600);
    this.bytes = existsSync(path) ? statSync(path).size : 0;
  }

  static open(options: FileLogSinkOptions): FileLogSink {
    return new FileLogSink(options.path ?? logPath(options.stateDir), {
      stateDir: options.stateDir,
      maxBytes: options.maxBytes ?? DEFAULT_MAX_BYTES,
      generations: options.generations ?? DEFAULT_GENERATIONS,
      mirrorToConsole: options.mirrorToConsole ?? true,
      now: options.now ?? (() => new Date()),
      exit: options.exit ?? ((code) => process.exit(code)),
    });
  }

  /** `<ISO8601> <LEVEL> <scope> <message>`, one line per record, stack frames indented so a tail
   *  or a `--follow` never splits a record ambiguously. */
  write(level: LogLevel, scope: string, message: string): void {
    if (this.closed) return;
    const stamp = this.options.now().toISOString();
    const [head = "", ...rest] = message.split("\n");
    const payload = [`${stamp} ${level} ${scope} ${head}`, ...rest.map((line) => `  ${line.trim()}`)]
      .join("\n")
      .concat("\n");
    const buffer = Buffer.from(payload, "utf8");
    this.rotateIfNeeded(buffer.length);
    writeSync(this.fd, buffer, 0, buffer.length);
    this.bytes += buffer.length;
    if (!this.options.mirrorToConsole) return;
    const stream = level === "WARN" || level === "ERROR" || level === "FATAL" ? process.stderr : process.stdout;
    stream.write(payload);
  }

  /** The `daemon.info` payload, minus the loopback token (§8.2). One line, because every record is
   *  one line: a pretty-printed object would be re-indented into invalid JSON by {@link write}. */
  banner(info: Record<string, unknown>): void {
    const { token: _token, ...rest } = info;
    this.write("INFO", "cadred", `=== start === ${JSON.stringify(rest)}`);
  }

  /** Capture what the daemon already emits — relay-forwarder and key-rotation failures included. */
  patchConsole(): void {
    if (this.saved.size > 0) return;
    for (const method of Object.keys(CONSOLE_LEVELS) as ConsoleMethod[]) {
      // Stored unbound, so `restoreConsole` puts back the identical function object.
      this.saved.set(method, console[method] as (...args: unknown[]) => void);
      console[method] = (...args: unknown[]): void => {
        const text = format(...args);
        const scoped = SCOPE_PREFIX_RE.exec(text);
        this.write(CONSOLE_LEVELS[method], scoped?.[1] ?? "daemon", scoped ? text.slice(scoped[0].length) : text);
      };
    }
  }

  restoreConsole(): void {
    for (const [method, original] of this.saved) console[method] = original;
    this.saved.clear();
  }

  /** Without these a detached daemon dies invisibly (§8.2). */
  installFatalHandlers(): void {
    if (this.fatalHandlers) return;
    const uncaught = (err: unknown): void => this.fatal("uncaughtException", err);
    const rejection = (reason: unknown): void => this.fatal("unhandledRejection", reason);
    this.fatalHandlers = { uncaught, rejection };
    process.on("uncaughtException", uncaught);
    process.on("unhandledRejection", rejection);
  }

  removeFatalHandlers(): void {
    if (!this.fatalHandlers) return;
    process.off("uncaughtException", this.fatalHandlers.uncaught);
    process.off("unhandledRejection", this.fatalHandlers.rejection);
    this.fatalHandlers = undefined;
  }

  tail(lines = ERROR_LOG_TAIL_LINES): string[] {
    let text: string;
    try {
      text = readFileSync(this.path, "utf8");
    } catch {
      return [];
    }
    return text.split("\n").filter((line) => line.length > 0).slice(-lines);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.restoreConsole();
    this.removeFatalHandlers();
    try {
      closeSync(this.fd);
    } catch {
      // Already closed by a rotation that failed; nothing further to flush.
    }
  }

  private fatal(kind: "uncaughtException" | "unhandledRejection", reason: unknown): void {
    const err = reason instanceof Error ? reason : new Error(String(reason));
    const frames = (err.stack ?? "").split("\n").slice(1).join("\n");
    const message = `${kind}: ${err.message}`;
    this.write("FATAL", "daemon", frames.length > 0 ? `${message}\n${frames}` : message);
    const logTail = this.tail();
    try {
      writeDaemonErrorFile(this.options.stateDir, {
        kind: "crash-on-start",
        message,
        hint: hintFor("crash-on-start"),
        logTail,
      });
    } catch {
      // The log line is already on disk; failing to write the summary must not mask the crash.
    }
    this.close();
    this.options.exit(1);
  }

  private rotateIfNeeded(pending: number): void {
    if (this.bytes === 0 || this.bytes + pending <= this.options.maxBytes) return;
    try {
      closeSync(this.fd);
    } catch {
      // Fall through: reopening below is what has to succeed.
    }
    const oldest = `${this.path}.${this.options.generations}`;
    try {
      unlinkSync(oldest);
    } catch {
      // No oldest generation yet.
    }
    for (let generation = this.options.generations - 1; generation >= 0; generation -= 1) {
      const from = generation === 0 ? this.path : `${this.path}.${generation}`;
      if (!existsSync(from)) continue;
      renameSync(from, `${this.path}.${generation + 1}`);
    }
    this.fd = openSync(this.path, "a", 0o600);
    this.bytes = 0;
  }
}
