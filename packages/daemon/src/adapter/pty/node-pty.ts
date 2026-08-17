import { createRequire } from "node:module";
import type { PtyChannel } from "../types.js";
import { filterConptyConsoleNoise } from "./conpty-noise.js";

/**
 * The one native dependency of `pty` mode (design §8.3), behind a loader and a structural type.
 *
 * ## Why `createRequire` and not `import`
 *
 * `node-pty` is CommonJS and reaches its addon with `require('../build/Release/pty.node')`. A
 * bundler that walks into it inlines that JavaScript and rewrites the addon `require` into esbuild's
 * `__require` shim, which throws `Dynamic require of "…" is not supported` — and it throws only from
 * the *built* artifact, which is exactly how `node:sqlite` broke the daemon in P1
 * (`conversation/store.ts`, fenced by `cli/src/build-integrity.test.ts`). Vitest inlines linked
 * workspace packages, so Vite would rewrite a dynamic `import("node-pty")` at test time too.
 *
 * A `require(...)` call is a plain function call with a string argument. Neither tool touches it, so
 * the specifier survives to runtime in all three environments: the workspace (`packages/adapter`'s
 * own `node_modules`), `dist/` (same), and the packaged engine, where `scripts/pack-engine.mjs`
 * places the package beside the bundle so this resolves under Node's ordinary algorithm.
 *
 * ## Why a structural type
 *
 * `node-pty` ships an ambient `declare module 'node-pty'` whose `onData` is typed `IEvent<string>`.
 * With `encoding: null` — which is what a byte channel needs — it delivers `Buffer`s instead, so its
 * own types are wrong for the way CADRE uses it. Declaring the two calls we make is both accurate
 * and keeps the addon out of this package's public `.d.ts`.
 */

interface NodePtyDisposable {
  dispose(): void;
}

interface NodePtyProcess {
  readonly pid: number;
  readonly cols: number;
  readonly rows: number;
  /**
   * `Buffer` with `encoding: null` on Unix — and `string` on Windows regardless, because
   * `windowsPtyAgent` calls `setEncoding('utf8')` on its output socket unconditionally. Declared as
   * both so the coercion in {@link spawnPty} is required by the type rather than remembered.
   */
  onData(listener: (chunk: Buffer | string) => void): NodePtyDisposable;
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): NodePtyDisposable;
  write(data: string | Buffer): void;
  kill(signal?: string): void;
  /**
   * `SIGWINCH` for the child, and the update of `cols`/`rows` that goes with it.
   *
   * Not optional in node-pty's own surface (it has been on `IPty` since 0.6), but declared here
   * anyway as the two properties that follow it: after a `resize`, `child.cols` and `child.rows`
   * report the new geometry, which is why {@link spawnPty}'s channel reads them through getters
   * rather than capturing them at spawn.
   */
  resize(cols: number, rows: number): void;
  /** node-pty >= 0.10. Declared optional so a prebuild that predates them is still callable. */
  pause?(): void;
  resume?(): void;
}

interface NodePtyModule {
  spawn(
    file: string,
    args: string[],
    options: {
      name?: string;
      cols?: number;
      rows?: number;
      cwd?: string;
      env?: Record<string, string | undefined>;
      encoding?: string | null;
      useConpty?: boolean;
    },
  ): NodePtyProcess;
}

/** Thrown when `pty` mode is asked for on an installation that has no working `node-pty`. */
export class PtyUnavailableError extends Error {
  constructor(cause: unknown) {
    super(
      "pty mode requires node-pty, which could not be loaded "
      + `(${cause instanceof Error ? cause.message : String(cause)}). `
      + "Install it for this platform, or use an sdk-mode binding.",
    );
    this.name = "PtyUnavailableError";
  }
}

let cached: NodePtyModule | undefined;

/**
 * Load `node-pty`, once.
 *
 * Not at module load: a daemon that never opens a terminal must not pay for a native addon, and —
 * more importantly — must still *start* on a platform where the addon is missing. `node-pty` ships
 * prebuilds for darwin-arm64/x64 and win32-arm64/x64 only, so on Linux it is compiled at install
 * time and a machine without a toolchain has none.
 */
export function loadNodePty(load: (specifier: string) => unknown = createRequire(import.meta.url)): NodePtyModule {
  if (cached !== undefined) return cached;
  try {
    cached = load("node-pty") as NodePtyModule;
    // Here rather than at each `kill()`, because node-pty's win32 `kill` *defers* the fork this
    // filters until the pseudoconsole's first data event — so there is no synchronous window of ours
    // to scope it to. See `conpty-noise.ts`. Idempotent, and a no-op off win32.
    filterConptyConsoleNoise();
  } catch (err) {
    // Wrapped, because the raw `Cannot find module 'node-pty'` reaches a user as a broken daemon
    // rather than as "this installation has no terminal mode; use sdk".
    throw new PtyUnavailableError(err);
  }
  return cached;
}

/** For tests: substitute a fake module, or reset to the real one with `undefined`. */
export function setNodePtyForTest(module: NodePtyModule | undefined): void {
  cached = module;
}

export interface SpawnPtyOptions {
  file: string;
  args: string[];
  cwd: string;
  cols: number;
  rows: number;
  /**
   * The child's complete environment, not an overlay — this is handed to the PTY verbatim.
   *
   * Defaults to the daemon's own for a measured reason: on Windows an *empty* environment makes
   * `CreateProcess` fail with error 87 (`ERROR_INVALID_PARAMETER`), because it has no `SystemRoot`,
   * so `{}` is not a neutral default but a guaranteed spawn failure.
   */
  env?: Record<string, string | undefined>;
  /** Overrides `TERM` for the child. `xterm-256color` is what every vendor TUI expects. */
  term?: string;
}

/**
 * A live PTY, exposed as the daemon-facing {@link PtyChannel} plus the two lifecycle hooks the
 * adapter needs.
 *
 * **`resize` is present now, and its former absence is worth recording.** §7.3 used to fix the size
 * when the binding was created — so this channel deliberately offered no resize, and a size change
 * was a new binding that the daemon priced as a restart of the agent. That was never a limit of the
 * technology (`shell.ts` has always called the same `child.resize`); it was a policy that bought one
 * settled geometry for several viewers and charged a process restart for a number nobody can guess
 * before they have seen the pane. `pty.resize` replaces it: the terminal follows the pane of
 * whoever may write, and the daemon arbitrates who that is.
 */
export interface PtyHandle {
  readonly channel: PtyChannel;
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): void;
  kill(): void;
}

/**
 * Whatever node-pty handed us, as the bytes {@link PtyChannel} promises.
 *
 * **`encoding: null` is not honoured on Windows.** `windowsPtyAgent` calls
 * `this._outSocket.setEncoding('utf8')` unconditionally (node-pty 1.1.0), so on win32 a "byte"
 * channel is handed a `string` no matter what the spawn options say; only `unixTerminal` checks the
 * option. Coercing here rather than at each consumer is the difference between one platform quirk and
 * a class of silent failures downstream: a string has no `byteLength`, so the daemon's ring accounts
 * every chunk as `NaN` (nothing ever evicts, and the escape-sequence scan never runs a single
 * iteration), and `Buffer.from(chunk.buffer, …)` throws on `undefined`.
 *
 * Re-encoding a decoded string is lossless for the traffic that matters: the socket decoded with a
 * `StringDecoder`, which stitches multi-byte characters across reads, and a sequence that was not
 * valid UTF-8 was already replaced with U+FFFD before this function could see it. What we cannot do
 * on that platform is carry invalid UTF-8 byte-exactly — that is node-pty's decision, made before the
 * data reaches CADRE, and it is why this is a coercion and not a fix.
 */
function toBytes(chunk: Buffer | string): Uint8Array {
  if (typeof chunk === "string") return new Uint8Array(Buffer.from(chunk, "utf8"));
  return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
}

export function spawnPty(options: SpawnPtyOptions): PtyHandle {
  const pty = loadNodePty();
  let exited = false;
  const child = pty.spawn(options.file, options.args, {
    name: options.term ?? "xterm-256color",
    cols: options.cols,
    rows: options.rows,
    cwd: options.cwd,
    env: options.env ?? process.env,
    // Raw bytes, not decoded strings. A chunk boundary routinely lands inside a multi-byte
    // character or an escape sequence, and re-encoding a partially decoded string would corrupt it;
    // the daemon's ring reassembles instead.
    encoding: null,
  });
  const channel: PtyChannel = {
    // **Getters, not the values captured at spawn** — the same shape `shell.ts` uses, and for the
    // same reason: these follow `resize`, so a consumer that read them once would letterbox every
    // viewer against a geometry the child no longer has. Read back from the process rather than
    // echoed from the request because node-pty is the authority on what it actually allocated.
    get cols() {
      return child.cols;
    },
    get rows() {
      return child.rows;
    },
    pid: child.pid,
    onData(listener) {
      const subscription = child.onData((chunk) => {
        listener(toBytes(chunk));
      });
      return () => subscription.dispose();
    },
    write(data) {
      child.write(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
    },
    resize(cols, rows) {
      if (exited) return;
      try {
        child.resize(cols, rows);
      } catch {
        // A resize of a PTY whose child has just gone throws on some platforms. The terminal is
        // ending either way, and a failed resize is not a reason to take the caller down with it.
        // Identical to `shell.ts`, deliberately: one behaviour for one call.
      }
    },
    // Real backpressure, not a courtesy: node-pty's `pause` stops reading the master, the pipe fills,
    // and the child's next write blocks. That is what keeps one viewer on a bad link from making the
    // daemon buffer a TUI's redraws without bound. Forwarded conditionally because the declared type
    // marks them optional — a channel whose process cannot pause reports that by leaving them off,
    // rather than by throwing from inside the daemon's pressure check.
    ...(typeof child.pause === "function" ? { pause: () => child.pause?.() } : {}),
    ...(typeof child.resume === "function" ? { resume: () => child.resume?.() } : {}),
  };
  return {
    channel,
    onExit(listener) {
      child.onExit((event) => {
        exited = true;
        listener(event);
      });
    },
    kill() {
      // A dead PTY's `kill` throws on some platforms, and stopping a session that already ended is
      // the normal path, not a failure.
      //
      // The `AttachConsole failed` report this used to wrap is filtered from `loadNodePty` instead:
      // node-pty's win32 kill can defer the fork that prints it until the pseudoconsole's first data
      // event, so a wrapper around this call catches it only when the terminal happened to be ready.
      // See `conpty-noise.ts`.
      if (exited) return;
      try {
        child.kill();
      } catch {
        // already gone
      }
    },
  };
}
