import { createRequire } from "node:module";
import type { PtyChannel } from "../types.js";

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
  onData(listener: (chunk: Buffer) => void): NodePtyDisposable;
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): NodePtyDisposable;
  write(data: string | Buffer): void;
  kill(signal?: string): void;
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
 * `resize` is absent by design: §7.3 fixes the size when the binding is created, so there is no
 * per-viewer resize to offer. The size a caller passes here is the only one this process will ever
 * have; changing it means a new binding, which the daemon prices as a restart.
 */
export interface PtyHandle {
  readonly channel: PtyChannel;
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): void;
  kill(): void;
}

export function spawnPty(options: SpawnPtyOptions): PtyHandle {
  const pty = loadNodePty();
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
    // Read back from the process rather than echoed from the request: node-pty is the authority on
    // what it actually allocated, and the snapshot every viewer letterboxes against must be that.
    cols: child.cols,
    rows: child.rows,
    pid: child.pid,
    onData(listener) {
      const subscription = child.onData((chunk) => {
        listener(chunk);
      });
      return () => subscription.dispose();
    },
    write(data) {
      child.write(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
    },
  };
  let exited = false;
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
      // the normal path, not a failure. Note for readers of a Windows daemon log: node-pty's own
      // kill forks `conpty_console_list_agent.js` with inherited stdio, and that helper prints
      // `Error: AttachConsole failed` when the console has already gone. It is the helper's stderr,
      // not a CADRE fault, and the PTY is killed either way.
      if (exited) return;
      try {
        child.kill();
      } catch {
        // already gone
      }
    },
  };
}
