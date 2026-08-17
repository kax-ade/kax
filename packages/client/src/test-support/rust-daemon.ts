/**
 * **A real `cadred`, in a real process, for a test that lives in TypeScript.**
 *
 * Every daemon-backed suite in this package used to construct the daemon: `new SessionManager({
 * registry })` with a JavaScript `FakeAdapter` handed to it, and afterwards `fake.sent` read
 * straight off the object. That worked because the shipping daemon *was* a library in this
 * workspace. It is not any more — it is `crates/cadred`, a Rust binary — so every one of those
 * seams is gone and the same tests have to be expressed against a process.
 *
 * This module is the whole of what that costs. It starts `cadre up` with:
 *
 * - a **state directory of its own** (`--state-dir`), so nothing touches `~/.cadre`, and two
 *   daemons in two vitest workers cannot fight over one lock;
 * - a **home directory of its own** (`USERPROFILE` on Windows, `HOME` elsewhere — the two variables
 *   `cadre_daemon_support::home::home_dir` reads), so mirror discovery and the liveness registry
 *   see what the test put there and nothing the developer has;
 * - **`--port 0`**, so the OS picks a free port and the test never races another process for one.
 *   The port is read back from the daemon's own banner rather than guessed;
 * - **`CADRE_FAKE_ADAPTER`**, when the test scripts an agent. See
 *   `crates/cadre-adapter/src/testing/fake.rs`: the config is a file, and what the fake observed is
 *   a second file this module reads back.
 *
 * # The two rules a reader of the observation file must obey
 *
 * Both are the fake adapter's, restated here because this is the reader:
 *
 * 1. **Discard the bytes after the last newline.** A record is appended as one buffer ending in
 *    `\n`, so the trailing chunk is the only one that can be half-written. {@link observationsOf}
 *    does that.
 * 2. **One daemon per observation file, a fresh path per run.** Each {@link startDaemon} mints a
 *    temp directory and puts the file in it, so this holds by construction.
 *
 * # Why the binary is built here rather than assumed
 *
 * A stale `crates/target/debug/cadre` is worse than a missing one: the suite passes against code
 * that is not the code under test. `cargo build` is a sub-second no-op when nothing changed, and
 * cargo's own lock serialises the workers, so building on demand is cheap and cannot be skipped by
 * accident. A machine with no cargo fails loudly and says what to install — it does not skip, which
 * would be a green run that tested nothing.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The repo root, from this file rather than from `process.cwd()` (vitest and playwright differ). */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");

const BINARY = join(REPO_ROOT, "crates", "target", "debug", process.platform === "win32" ? "cadre.exe" : "cadre");

/** One scripted event, in the shape `FakeAdapterConfig.scripted` takes. */
export interface ScriptedEvent {
  kind: string;
  data?: unknown;
}

/** `FakeAdapterConfig`, as this side spells it. Unknown keys are refused by the daemon. */
export interface FakeAdapterOptions {
  scripted?: ScriptedEvent[];
  /**
   * Keep the agent's stream open until `stop()`.
   *
   * **Required by any test that answers a permission request, or sends input.** A stream that
   * closes is an agent that exited: the daemon withdraws the questions a departed agent was
   * holding, and a write to a dead conversation awakens it rather than being delivered.
   */
  keepOpen?: boolean;
  respondPermissionError?: string;
  sessionScopedApprovals?: boolean;
  vendor?: "claude" | "codex";
}

export interface DaemonOptions {
  /** Script an agent. Omitted, the daemon registers whatever real drivers this machine has. */
  fake?: FakeAdapterOptions;
  /** Adopt conversations started outside CADRE. Off unless a test put a transcript in `home`. */
  mirror?: boolean;
  /**
   * The daemon's home directory. Defaults to a fresh empty one, which is what makes a suite
   * independent of the developer's `~/.claude`.
   */
  home?: string;
  /** The turn lease, so a test about the idle auto-release does not wait a minute for it. */
  turnTimeoutMs?: number;
  env?: Record<string, string>;
}

/** One line of the fake adapter's observation file. */
export type FakeObservation =
  | { type: "start"; seq: number; cwd: string }
  | { type: "sent"; seq: number; text: string }
  | { type: "decision"; seq: number; requestId: string; decision: string; scope: string; by?: { userId: string; name: string } | null }
  | { type: "decisionRefused"; seq: number; requestId: string; decision: string; scope: string; error: string }
  | { type: "stop"; seq: number };

export interface RunningDaemon {
  readonly url: string;
  readonly port: number;
  readonly stateDir: string;
  readonly home: string;
  /** Everything the fake adapter has recorded so far, in order. Empty when no fake was configured. */
  observations(): FakeObservation[];
  /** `sent` — the inputs the daemon delivered to the agent, in order. */
  sent(): string[];
  /** `decisions` — every permission answer the agent **accepted**, in order. */
  decisions(): { requestId: string; decision: string; scope: string; by?: { userId: string; name: string } | null }[];
  /** The daemon's own stdout+stderr, for a failure that has to say what the daemon thought. */
  output(): string;
  stop(): Promise<void>;
}

let built = false;

/**
 * Build `cadre` if this process has not already, and return its path.
 *
 * Exported so a Playwright `globalSetup`-style hook can pay the cost once, before any test's
 * timeout is running.
 */
export function ensureCadreBinary(): string {
  if (built) return BINARY;
  const build = spawnSync("cargo", ["build", "-p", "cadre-cli", "--locked"], {
    cwd: join(REPO_ROOT, "crates"),
    encoding: "utf8",
    // 10 minutes: a cold workspace compiles ~250 crates. A warm one is under a second.
    timeout: 10 * 60_000,
  });
  if (build.error !== undefined && (build.error as NodeJS.ErrnoException).code === "ENOENT") {
    throw new Error(
      "cargo is not on PATH, and these suites drive the real Rust cadred. Install the Rust "
        + "toolchain (https://rustup.rs) and re-run; skipping them would be a green run that "
        + "tested nothing.",
    );
  }
  if (build.status !== 0) {
    throw new Error(`cargo build -p cadre-cli failed (${build.status}):\n${build.stdout}\n${build.stderr}`);
  }
  built = true;
  return BINARY;
}

/** Parse an observation file the way the fake adapter's header requires. */
export function observationsOf(path: string): FakeObservation[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    // The daemon has not loaded its config yet. "Nothing recorded" is the honest answer, and a
    // caller polling for a record will come back.
    return [];
  }
  const lines = text.split("\n");
  // The trailing chunk is the only one that can be a half-written record. Never parsed.
  lines.pop();
  return lines.filter((line) => line !== "").map((line) => JSON.parse(line) as FakeObservation);
}

/**
 * Start a daemon and wait until it is listening.
 *
 * Resolves once the daemon has printed the URL it bound, which is the only readiness signal that
 * cannot be early: it is written after the socket is accepting.
 */
export async function startDaemon(options: DaemonOptions = {}): Promise<RunningDaemon> {
  const binary = ensureCadreBinary();
  const root = mkdtempSync(join(tmpdir(), "cadre-e2e-"));
  const stateDir = join(root, "state");
  const home = options.home ?? join(root, "home");
  mkdirSync(home, { recursive: true });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    // Both spellings, so one call works on either platform: `home_dir` reads `USERPROFILE` on
    // Windows and `HOME` elsewhere, and setting the one this platform ignores costs nothing.
    HOME: home,
    USERPROFILE: home,
    // `HOMEDRIVE`/`HOMEPATH` are the Windows *fallback*, and they name the developer's real home.
    // Left in place they would win nothing (USERPROFILE is read first) — but only while it stays
    // set, so they are cleared rather than trusted.
    HOMEDRIVE: undefined,
    HOMEPATH: undefined,
    // A daemon inherits `CADRE_CONFIG_DIR` from whoever started it, and a developer with one
    // exported would have every test share their real state directory. `--state-dir` sets this
    // variable in the child, so clearing it here only removes an ambiguity.
    CADRE_CONFIG_DIR: undefined,
    ...options.env,
  };
  if (options.turnTimeoutMs !== undefined) env.CADRE_TURN_TIMEOUT_MS = String(options.turnTimeoutMs);

  let observationsPath: string | undefined;
  if (options.fake !== undefined) {
    observationsPath = join(root, "observations.jsonl");
    const config = {
      scripted: (options.fake.scripted ?? []).map((event) => ({ kind: event.kind, data: event.data ?? null })),
      keepOpen: options.fake.keepOpen ?? false,
      ...(options.fake.respondPermissionError === undefined ? {} : { respondPermissionError: options.fake.respondPermissionError }),
      ...(options.fake.sessionScopedApprovals === undefined ? {} : { sessionScopedApprovals: options.fake.sessionScopedApprovals }),
      ...(options.fake.vendor === undefined ? {} : { vendor: options.fake.vendor }),
      observations: observationsPath,
    };
    const configPath = join(root, "fake-adapter.json");
    writeFileSync(configPath, JSON.stringify(config));
    env.CADRE_FAKE_ADAPTER = configPath;
  }

  const args = ["up", "--port", "0", "--state-dir", stateDir];
  if (options.mirror !== true) args.push("--no-mirror");

  const child: ChildProcess = spawn(binary, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  let transcript = "";
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => (transcript += chunk));
  child.stderr?.on("data", (chunk: string) => (transcript += chunk));

  const port = await new Promise<number>((resolvePort, reject) => {
    const deadline = setTimeout(() => {
      reject(new Error(`the daemon never said it was listening within 30s. Its output was:\n${transcript}`));
    }, 30_000);
    const settle = () => {
      // The banner: `cadre daemon listening on ws://127.0.0.1:<port>`. Read rather than assumed,
      // because `--port 0` means only the daemon knows which one it got.
      const match = /listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(transcript);
      if (match === null) return;
      clearTimeout(deadline);
      child.stdout?.off("data", settle);
      child.stderr?.off("data", settle);
      resolvePort(Number(match[1]));
    };
    child.stdout?.on("data", settle);
    child.stderr?.on("data", settle);
    child.on("exit", (code) => {
      clearTimeout(deadline);
      reject(new Error(`the daemon exited (${code}) before it was listening. Its output was:\n${transcript}`));
    });
    child.on("error", (error) => {
      clearTimeout(deadline);
      reject(error);
    });
  });

  const exited = new Promise<void>((done) => child.on("exit", () => done()));
  let stopped = false;
  const observations = (): FakeObservation[] =>
    observationsPath === undefined ? [] : observationsOf(observationsPath);

  return {
    url: `ws://127.0.0.1:${port}`,
    port,
    stateDir,
    home,
    observations,
    sent: () =>
      observations()
        .filter((o): o is Extract<FakeObservation, { type: "sent" }> => o.type === "sent")
        .map((o) => o.text),
    decisions: () =>
      observations()
        .filter((o): o is Extract<FakeObservation, { type: "decision" }> => o.type === "decision")
        .map(({ requestId, decision, scope, by }) => ({ requestId, decision, scope, by })),
    output: () => transcript,
    async stop() {
      if (stopped) return;
      stopped = true;
      /**
       * Asked to leave before it is killed, and the difference is the shells and agents it holds.
       *
       * `daemon.shutdown` runs the real teardown — every PTY child is stopped and every session
       * closed. A `SIGTERM`/`TerminateProcess` skips all of that on Windows, leaving a `cmd.exe`
       * per terminal the suite opened, alive for the rest of the run.
       */
      await shutdownGracefully(`ws://127.0.0.1:${port}`).catch(() => undefined);
      const left = await Promise.race([
        exited.then(() => true),
        new Promise<boolean>((r) => setTimeout(() => r(false), 5_000)),
      ]);
      if (!left) {
        child.kill();
        await Promise.race([exited, new Promise<void>((r) => setTimeout(r, 2_000))]);
      }
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        // A Windows handle still open on a log file is not a test failure.
      }
    },
  };
}

/** Ask a daemon to exit, over its own protocol, and wait for the ack. */
async function shutdownGracefully(url: string): Promise<void> {
  await new Promise<void>((done, fail) => {
    const socket = new WebSocket(url);
    const give = setTimeout(() => {
      socket.close();
      done();
    }, 4_000);
    socket.addEventListener("open", () => socket.send(JSON.stringify({ type: "daemon.shutdown" })));
    socket.addEventListener("message", (event: MessageEvent) => {
      const message = JSON.parse(String(event.data)) as { type?: string };
      if (message.type !== "daemon.shutdown.ack") return;
      clearTimeout(give);
      socket.close();
      done();
    });
    socket.addEventListener("error", () => {
      clearTimeout(give);
      fail(new Error("could not reach the daemon to shut it down"));
    });
  });
}

/**
 * What a test driving a daemon process is given, and why it is not vitest's 5 s default.
 *
 * A daemon-backed case pays for a `cargo build` no-op, a process start and a socket before its
 * first assertion. At 5 s the *test* dies first, so a real regression — input that never reaches
 * the agent, a decision the daemon drops — is reported as an unlabelled timeout instead of as the
 * `waitFor` message that names it. This is comfortably above {@link waitFor}'s own default so the
 * message always wins the race.
 */
export const DAEMON_TEST_TIMEOUT_MS = 60_000;

/** Poll until `condition` holds, or fail with what it was still waiting for. */
export async function waitFor(condition: () => boolean, message = "waitFor timeout", ms = 15_000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > ms) throw new Error(message);
    await new Promise((r) => setTimeout(r, 10));
  }
}
