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
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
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
  /**
   * End the first session at once and keep every later one open: a conversation that finished,
   * then is awakened by a message. See `FakeAdapterConfig::end_first_start`.
   */
  endFirstStart?: boolean;
  respondPermissionError?: string;
  sessionScopedApprovals?: boolean;
  vendor?: "claude" | "codex";
  /**
   * Stand in for the **pty** driver rather than the sdk one, with a terminal that prints `output`
   * and reports `pid`.
   *
   * One fake serves one mode, so a test that needs both an sdk and a pty agent starts two daemons.
   */
  pty?: { output?: string; pid?: number };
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
  /**
   * Reuse a state directory instead of getting a fresh one.
   *
   * The state directory holds `cadre.db`, and with it everything the daemon remembers *between*
   * runs — derived mirror titles among it. A fresh one per start is right for almost every test,
   * and is exactly wrong for the one question that needs two boots over the same corpus: whether
   * work done on the first boot is repeated on the second.
   *
   * **It must live outside the daemon's own temp root**, which {@link RunningDaemon.stop} removes
   * whole; a path inside it is refused rather than silently deleted. That refusal exists because the
   * silent version already cost a wrong answer: a second boot handed the first daemon's `stateDir`
   * started cold, and the resulting "the title memo does not persist" was a property of this
   * harness rather than of the daemon.
   */
  stateDir?: string;
  /** The turn lease, so a test about the idle auto-release does not wait a minute for it. */
  turnTimeoutMs?: number;
  env?: Record<string, string>;
}

/** One line of the fake adapter's observation file. */
export type FakeObservation =
  | { type: "start"; seq: number; cwd: string; cols?: number; rows?: number }
  | { type: "sent"; seq: number; text: string }
  | { type: "decision"; seq: number; requestId: string; decision: string; scope: string; by?: { userId: string; name: string } | null }
  | { type: "decisionRefused"; seq: number; requestId: string; decision: string; scope: string; error: string }
  | { type: "stop"; seq: number };

/**
 * Every running daemon's token, by the URL it listens on (#746).
 *
 * A registry rather than a field threaded through every helper because the thing a test has in
 * hand at the dial is a *URL* - `store.daemonUrl`, a proxy's upstream - and the question it needs
 * answered is exactly the one the desktop host answers: "the token for this URL, if it is a daemon
 * I know". Entries go when the daemon stops, so a port the OS hands out again is not mistaken for
 * the dead daemon's.
 */
const loopbackTokens = new Map<string, string>();

/**
 * The token for a daemon this harness started at `url`, or `undefined`. Shaped like the desktop
 * host's `cadre_loopback_token`, so it can be handed to `createController` as `loopbackToken`.
 */
export async function loopbackTokenOf(url: string): Promise<string | undefined> {
  return loopbackTokens.get(url);
}

/** A `client.hello` for `url`, carrying the daemon's token when the harness knows it. */
export function helloFor(url: string, userId: string, name: string): { type: "client.hello"; userId: string; name: string; token?: string } {
  const token = loopbackTokens.get(url);
  return { type: "client.hello", userId, name, ...(token === undefined ? {} : { token }) };
}

export interface RunningDaemon {
  readonly url: string;
  readonly port: number;
  /**
   * The loopback capability token this daemon minted, read from its `daemon.lock` (#746).
   *
   * The daemon requires it in `client.hello` by default, exactly as a shipped one does, so a client
   * a test builds must present it: {@link loopbackTokenOf} is the source to hand a controller, and
   * {@link control} and {@link interceptingProxy} attach it themselves.
   */
  readonly token: string;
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
  /**
   * This daemon's account of itself, for a failure message.
   *
   * Port, directories, whether the process is still alive, how much the fake adapter recorded, and
   * the tail of {@link RunningDaemon.output}. Written for the failure nobody is watching: an
   * intermittent one seen once on someone else's machine, whose whole diagnosis is the text that
   * scrolled past (#371 is exactly that, and the daemon's own log was not in it).
   */
  describe(): string;
  /**
   * {@link waitFor}, with {@link RunningDaemon.describe} attached to the failure.
   *
   * A method rather than an argument to the free function on purpose: a daemon-backed wait that
   * times out with no word from the daemon is the shape of report that cannot be acted on, and the
   * only reliable way to stop writing one is for the diagnostics to come along by construction.
   */
  waitFor(condition: () => boolean, message: string, ms?: number): Promise<void>;
  stop(): Promise<void>;
}

/**
 * `CADRE_TEST_BINARY` — a `cadre` that is already built, and a promise not to build one.
 *
 * CI sets it, to a binary a single job compiled and published as an artifact. That matters for more
 * than the two or three minutes it saves per job: it takes `cargo` out of the *test* path
 * altogether. See {@link resolveCadreBinary}.
 */
const BINARY_ENV = "CADRE_TEST_BINARY";
/*
  Point it at a **debug** build. A release daemon refuses a web page's `Origin` at the upgrade
  (#746, `crates/cadre-transport/src/origin.rs`), and a suite whose page - or jsdom - dials the
  daemon directly presents `http://localhost:<port>`, which only a debug daemon admits. CI builds
  debug (`ci.yml`, `cargo build -p cadre-cli`), and the Playwright specs dial through
  `interceptingProxy`, whose upstream leg sends no `Origin` at all.
*/

/**
 * Where the `cadre` these suites drive is, without building anything.
 *
 * **Nothing here may block.** A `spawnSync` in a test body stalls the event loop, and both runners
 * implement their timeouts as JS timers — so a slow or blocked build cannot be interrupted by
 * either, and a suite that would have failed in 60 s instead runs until the *job* is cancelled,
 * taking its log with it. The build therefore happens exactly once, in a global setup, before any
 * worker exists ({@link buildCadreBinary}), or not at all when CI has already published one.
 */
export function resolveCadreBinary(): string {
  const provided = process.env[BINARY_ENV];
  if (provided !== undefined && provided !== "") return provided;
  if (!existsSync(BINARY)) {
    throw new Error(
      `${BINARY} does not exist, and these suites drive the real Rust cadred rather than a `
        + "double of it. Run `cargo build -p cadre-cli` under `crates/`, or set "
        + `${BINARY_ENV} to a binary you already have. (The vitest and Playwright global setups `
        + "do the former for you, so seeing this means one of them did not run.)",
    );
  }
  return BINARY;
}

/**
 * Build `cadre`, for a global setup to call **once** before any test runs.
 *
 * A no-op when `CADRE_TEST_BINARY` names one, which is how CI avoids compiling the same binary in
 * three jobs. Fails loudly without `cargo` rather than skipping the suites that need it: a skip
 * would be a green run that tested nothing.
 */
export function buildCadreBinary(): string {
  const provided = process.env[BINARY_ENV];
  if (provided !== undefined && provided !== "") {
    if (!existsSync(provided)) throw new Error(`${BINARY_ENV}=${provided} does not exist`);
    return provided;
  }
  const build = spawnSync(
    "cargo",
    [
      "build",
      "-p",
      "cadre-cli",
      "--locked",
    ],
    {
      cwd: join(REPO_ROOT, "crates"),
      encoding: "utf8",
      stdio: ["ignore", "inherit", "inherit"],
      // 15 minutes: a cold workspace compiles ~250 crates, which took 2m40s on a four-core CI runner
      // and is under a second warm. Bounded so a wedged cargo is reported rather than waited on.
      timeout: 15 * 60_000,
    },
  );
  if (build.error !== undefined && (build.error as NodeJS.ErrnoException).code === "ENOENT") {
    throw new Error(
      "cargo is not on PATH, and these suites drive the real Rust cadred. Install the Rust "
        + `toolchain (https://rustup.rs), or set ${BINARY_ENV} to a binary you already have; `
        + "skipping them would be a green run that tested nothing.",
    );
  }
  if (build.error !== undefined) throw build.error;
  if (build.status !== 0) throw new Error(`cargo build -p cadre-cli failed (${build.status})`);
  const pluginsDir = join(REPO_ROOT, "plugins");
  if (existsSync(join(pluginsDir, "Cargo.toml"))) {
    const providerBuild = spawnSync(
      "cargo",
      [
        "build",
        "-p",
        "cadre-provider-claude",
        "-p",
        "cadre-provider-codex",
        "-p",
        "cadre-acp",
        "--locked",
      ],
      {
        cwd: pluginsDir,
        encoding: "utf8",
        stdio: ["ignore", "inherit", "inherit"],
        timeout: 15 * 60_000,
      },
    );
    if (providerBuild.error !== undefined) throw providerBuild.error;
    if (providerBuild.status !== 0) {
      throw new Error(`cargo build native providers in plugins/ failed (${providerBuild.status})`);
    }
  }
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
  const binary = resolveCadreBinary();
  const root = mkdtempSync(join(tmpdir(), "cadre-e2e-"));
  if (options.stateDir !== undefined && !relative(root, options.stateDir).startsWith("..")) {
    throw new Error(
      `startDaemon: stateDir ${options.stateDir} is inside the daemon root ${root}, which stop() `
      + "removes — a second boot would find it gone. Pass a directory the caller owns.",
    );
  }
  const stateDir = options.stateDir ?? join(root, "state");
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
    // **Every variable this harness sets is also cleared**, because a child inherits the
    // developer's shell. One exported `CADRE_CONFIG_DIR` would put every test in their real state
    // directory; one exported `CADRE_FAKE_ADAPTER` would make a `startDaemon()` that asked for no
    // fake fabricate agent output anyway, and point several workers at one observation file, whose
    // load truncates it. Cleared before the options below, so an explicit value still wins.
    CADRE_CONFIG_DIR: undefined,
    CADRE_FAKE_ADAPTER: undefined,
    CADRE_TURN_TIMEOUT_MS: undefined,
    ...options.env,
  };
  if (options.turnTimeoutMs !== undefined) env.CADRE_TURN_TIMEOUT_MS = String(options.turnTimeoutMs);

  let observationsPath: string | undefined;
  if (options.fake !== undefined) {
    observationsPath = join(root, "observations.jsonl");
    const config = {
      scripted: (options.fake.scripted ?? []).map((event) => ({ kind: event.kind, data: event.data ?? null })),
      keepOpen: options.fake.keepOpen ?? false,
      ...(options.fake.endFirstStart === undefined ? {} : { endFirstStart: options.fake.endFirstStart }),
      ...(options.fake.respondPermissionError === undefined ? {} : { respondPermissionError: options.fake.respondPermissionError }),
      ...(options.fake.sessionScopedApprovals === undefined ? {} : { sessionScopedApprovals: options.fake.sessionScopedApprovals }),
      ...(options.fake.vendor === undefined ? {} : { vendor: options.fake.vendor }),
      ...(options.fake.pty === undefined
        ? {}
        : { pty: { output: options.fake.pty.output ?? "", ...(options.fake.pty.pid === undefined ? {} : { pid: options.fake.pty.pid }) } }),
      observations: observationsPath,
    };
    const configPath = join(root, "fake-adapter.json");
    writeFileSync(configPath, JSON.stringify(config));
    env.CADRE_FAKE_ADAPTER = configPath;
  }

  const args = ["up", "--port", "0", "--state-dir", stateDir];
  if (options.mirror !== true) args.push("--no-mirror");

  const child: ChildProcess = spawn(binary, args, {
    env,
    stdio: ["ignore", "pipe", "pipe"],
    /**
     * **Its own process group on POSIX, so the whole tree can be ended.**
     *
     * A daemon spawns pty children — a `sh` per terminal a suite opens. Signalling the daemon alone
     * leaves those orphaned, and an orphan holding a pty is a process the runner's own exit has to
     * wait behind. With a group, {@link RunningDaemon.stop} can address the tree. Windows has no
     * process groups in this sense and `detached` there means "new console", which is not wanted, so
     * it is POSIX-only and `taskkill /T` does the same job on the other side.
     */
    detached: process.platform !== "win32",
  });
  /**
   * **Unreferenced, all three.**
   *
   * This is the fence for the failure that cost two 30-minute CI cancellations rather than two test
   * failures: with a referenced child and referenced pipes, *any* daemon still alive at the end of a
   * run keeps the runner's event loop alive, so a leak anywhere in a suite presents as a job that
   * hangs until the workflow kills it — and a cancelled job uploads no log and no artifact, so the
   * one thing that would say which suite it was is discarded.
   *
   * Unreferencing costs nothing a test can observe: while a test is running there is always another
   * handle (a socket, a timer) holding the loop, and `exited` still resolves because the `exit`
   * event still fires. It only removes the harness's ability to be the *last* thing standing.
   */
  child.unref();
  // The pipes are `Socket`s at run time and `Readable`s in the types, and only the former has
  // `unref` — so the cast is narrowing to what node actually hands back, and the optional call is
  // what makes it safe if that ever stops being true.
  for (const pipe of [child.stdout, child.stderr]) {
    (pipe as unknown as { unref?: () => void } | null)?.unref?.();
  }
  let transcript = "";
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => (transcript += chunk));
  child.stderr?.on("data", (chunk: string) => (transcript += chunk));
  /**
   * Attached **before** the readiness wait, not after it.
   *
   * `stop()` needs to know the process has gone, and an `exit` that fires in the window between the
   * banner and a listener attached afterwards is one nobody hears — after which `stop` waits out its
   * whole budget on a process that is already dead.
   */
  const exited = new Promise<void>((done) => child.on("exit", () => done()));
  // Recorded rather than derived from `child.killed`, which reports the *signal being sent* and is
  // true for a process that has not gone yet. A failure message needs the difference: "the daemon
  // is still up and said nothing" and "the daemon died" are different bugs.
  let exit: { code: number | null; signal: string | null } | undefined;
  child.on("exit", (code, signal) => (exit = { code, signal }));

  const port = await new Promise<number>((resolvePort, reject) => {
    // A start that never becomes ready still leaves a *process*, and the caller is about to be
    // handed a rejection rather than a handle — so there is nothing left that could stop it. Killed
    // here or it outlives the run.
    const abandon = (error: Error) => {
      endTree(child, "SIGKILL");
      reject(error);
    };
    const deadline = setTimeout(() => {
      abandon(new Error(`the daemon never said it was listening within 30s. Its output was:\n${transcript}`));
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
      abandon(error);
    });
  });

  // Written before the port is published (the lock holds the token from the moment it exists), so
  // by the banner it is there to read.
  let token: unknown;
  try {
    token = (JSON.parse(readFileSync(join(stateDir, "daemon.lock"), "utf8")) as { token?: unknown }).token;
  } catch {
    token = undefined;
  }
  if (typeof token !== "string" || token === "") {
    endTree(child, "SIGKILL");
    throw new Error(`the daemon's lock at ${stateDir} carries no loopback token`);
  }
  const url = `ws://127.0.0.1:${port}`;
  loopbackTokens.set(url, token);

  let stopped = false;
  const observations = (): FakeObservation[] =>
    observationsPath === undefined ? [] : observationsOf(observationsPath);

  /** The last few lines of the daemon's log — the whole of it is minutes of chatter. */
  const tail = (lines: number): string => {
    const all = transcript.split("\n").filter((line) => line !== "");
    return all.slice(-lines).join("\n");
  };
  const describe = (): string =>
    [
      `pid ${child.pid ?? "?"} on port ${port}, ${exit === undefined ? "still running" : `exited (code ${exit.code}, signal ${exit.signal})`}`,
      `state dir ${stateDir}`,
      `home ${home}`,
      `${observations().length} fake-adapter observation(s)${observationsPath === undefined ? " (no fake adapter configured)" : ""}`,
      `its own last 20 log lines:\n${tail(20)}`,
    ].join("\n  ");

  return {
    url,
    port,
    token,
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
    describe,
    async waitFor(condition, message, ms) {
      await waitFor(condition, message, ms, describe);
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      /**
       * Asked to leave, then told, then ended — and the whole escalation fits in six seconds.
       *
       * `daemon.shutdown` runs the real teardown: every PTY child stopped, every session closed. A
       * signal skips all of that and leaves a shell per terminal the suite opened, so asking first
       * is what keeps a run from accumulating them.
       *
       * The budget matters because this is called from an `afterEach`, and vitest's hook timeout is
       * 10 s: an escalation that could exceed it would turn a daemon that will not leave into a hook
       * failure naming no test. Two seconds per stage, and the last stage is `SIGKILL` to the whole
       * *tree* — `child.kill()` is `SIGTERM` on Linux, which a daemon mid-shutdown can outlast, and
       * which never reaches its pty children at all.
       */
      const gone = async (ms: number) => {
        let timer: NodeJS.Timeout | undefined;
        try {
          return await Promise.race([
            exited.then(() => true),
            new Promise<boolean>((r) => {
              timer = setTimeout(() => r(false), ms);
            }),
          ]);
        } finally {
          // Cleared, not left to fire: the losing timer of every race would otherwise hold the event
          // loop for its full duration after the answer was already known.
          if (timer !== undefined) clearTimeout(timer);
        }
      };
      await shutdownGracefully(url, token, 2_000).catch(() => undefined);
      loopbackTokens.delete(url);
      if (!(await gone(2_000))) {
        endTree(child, "SIGTERM");
        if (!(await gone(2_000))) {
          endTree(child, "SIGKILL");
          await gone(2_000);
        }
      }
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        // A Windows handle still open on a log file is not a test failure.
      }
    },
  };
}

/**
 * End a daemon **and everything it started**.
 *
 * A daemon owns pty children, and `ChildProcess.kill` signals one pid. On POSIX the daemon was given
 * its own process group (`detached`), so a negative pid addresses the group; on Windows there is no
 * equivalent and `taskkill /T` walks the tree instead. Best-effort throughout: by the time this runs
 * the process is often already gone, and "no such process" is the outcome being asked for.
 */
function endTree(child: ChildProcess, signal: "SIGTERM" | "SIGKILL"): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform === "win32") {
    // `/T` is the tree and `/F` is unconditional; there is no graceful spelling on Windows, which is
    // why `daemon.shutdown` is asked for first.
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    // The group is gone. Try the process alone in case it was never given one.
    try {
      child.kill(signal);
    } catch {
      // Already reaped.
    }
  }
}

/** Ask a daemon to exit, over its own protocol, and wait for the ack. */
async function shutdownGracefully(url: string, token: string, timeoutMs: number): Promise<void> {
  await new Promise<void>((done, fail) => {
    const socket = new WebSocket(url);
    const give = setTimeout(() => {
      socket.close();
      done();
    }, timeoutMs);
    // Authenticated first: without the token the daemon drops the request in silence and this
    // teardown degrades to a signal, which skips the PTY cleanup it exists for.
    socket.addEventListener("open", () => {
      socket.send(JSON.stringify({ type: "client.hello", userId: "harness", name: "harness", token }));
      socket.send(JSON.stringify({ type: "daemon.shutdown" }));
    });
    socket.addEventListener("message", (event: MessageEvent) => {
      const message = JSON.parse(String(event.data)) as { type?: string };
      if (message.type !== "daemon.shutdown.ack") return;
      clearTimeout(give);
      socket.close();
      done();
    });
    socket.addEventListener("error", () => {
      clearTimeout(give);
      // Closed on this path too. A socket left in `CONNECTING` is a referenced handle, and the whole
      // point of this teardown is that nothing it touches outlives it.
      socket.close();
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

/**
 * Poll until `condition` holds, or fail with what it was still waiting for.
 *
 * `describe` is evaluated **only on the failure path**, which is what lets a caller hand over
 * something expensive (a daemon's whole log) without paying for it on every poll. It is also
 * evaluated **defensively**: a diagnostic that throws (a half-written observation line, a log file
 * that has gone) would otherwise replace the timeout it exists to explain with a `SyntaxError`
 * naming neither. The elapsed time is part of the message for a reason: "waited 15 s" and "waited
 * 40 ms because the process had already died" are the same sentence otherwise.
 */
export async function waitFor(
  condition: () => boolean,
  message = "waitFor timeout",
  ms = 15_000,
  describe?: () => string,
): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    const waited = Date.now() - start;
    if (waited > ms) {
      let context = "";
      if (describe !== undefined) {
        try {
          context = `\n  ${describe()}`;
        } catch (error) {
          context = `\n  (the diagnostics themselves failed: ${String(error)})`;
        }
      }
      throw new Error(`${message} (waited ${waited}ms)${context}`);
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

/* ------------------------------------------------------------------ *
 * Driving the daemon from the *test* rather than from the app
 * ------------------------------------------------------------------ */

/**
 * A second connection, for the things a Playwright spec used to do by calling a method on the
 * `SessionManager` it had built — `listSessionSummaries()`, `session.rename`, seeding a spawn.
 *
 * Deliberately **not** the app's own connection. These specs assert on what the daemon believes
 * against what the page shows, and reading both out of the page would collapse the two into one
 * claim.
 */
export interface DaemonControl {
  send(command: Record<string, unknown>): void;
  /** Every event this connection has received, newest last. */
  events(): Record<string, unknown>[];
  /** The daemon's roster, re-asked each time. */
  sessions(): Promise<Record<string, unknown>[]>;
  close(): void;
}

/** Connect a control channel and say hello, so the daemon has an identity for it. */
export async function control(url: string, userId = "control", name = "Control"): Promise<DaemonControl> {
  const socket = new WebSocket(url);
  const seen: Record<string, unknown>[] = [];
  socket.addEventListener("message", (event: MessageEvent) => {
    seen.push(JSON.parse(String(event.data)) as Record<string, unknown>);
  });
  await new Promise<void>((done, fail) => {
    const give = setTimeout(() => fail(new Error(`could not open a control connection to ${url}`)), 20_000);
    socket.addEventListener("open", () => {
      clearTimeout(give);
      done();
    });
    socket.addEventListener("error", () => {
      clearTimeout(give);
      fail(new Error(`could not open a control connection to ${url}`));
    });
  });
  socket.send(JSON.stringify(helloFor(url, userId, name)));
  return {
    send: (command) => socket.send(JSON.stringify(command)),
    events: () => [...seen],
    async sessions() {
      const before = seen.length;
      socket.send(JSON.stringify({ type: "session.list" }));
      await waitFor(
        () => seen.slice(before).some((e) => e.type === "session.list.result"),
        "the daemon never answered session.list",
      );
      const result = [...seen].reverse().find((e) => e.type === "session.list.result")!;
      return (result.sessions ?? []) as Record<string, unknown>[];
    },
    close: () => socket.close(),
  };
}

/**
 * Write a Claude transcript into a daemon's home, where mirror discovery will find it.
 *
 * The shape is the one `locate_claude` requires and no more: the file's stem is the conversation's
 * native id, and the **first line** must carry a non-empty `cwd` — that is the whole of how a
 * discovered conversation says where it is running. The rest of the lines are ordinary transcript
 * records, normalized by the same code that reads a real one.
 *
 * @returns the native session id, which is also what a liveness registry entry must join on.
 */
export function writeClaudeTranscript(home: string, options: { sessionId: string; cwd: string; assistantText: string }): string {
  const dir = join(home, ".claude", "projects", options.cwd.replace(/[:\\/.]/g, "-"));
  mkdirSync(dir, { recursive: true });
  const lines = [
    { uuid: "u-1", parentUuid: null, type: "user", cwd: options.cwd, message: { content: "started outside cadre" } },
    {
      uuid: "u-2",
      parentUuid: "u-1",
      type: "assistant",
      cwd: options.cwd,
      message: { id: "m-1", content: [{ type: "text", text: options.assistantText }] },
    },
  ];
  writeFileSync(join(dir, `${options.sessionId}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
  return options.sessionId;
}

/**
 * Publish a `~/.claude/sessions/<pid>.json` entry, which is how a daemon learns that something it
 * does not manage is executing a conversation.
 *
 * **The pid has to be a process that exists**, because the probe tests it: an entry naming a dead
 * one is skipped, and the conversation reads `dead` — the opposite of what an occupancy test needs.
 * `startedAt` is left off deliberately; the probe reads its absence as "cannot rule this out on
 * boot time", which is what a fabricated entry should say rather than a timestamp it invented.
 */
export function writeLivenessEntry(home: string, entry: { pid: number; sessionId: string; cwd: string }): void {
  const dir = join(home, ".claude", "sessions");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${entry.pid}.json`), JSON.stringify({ pid: entry.pid, sessionId: entry.sessionId, cwd: entry.cwd }));
}

/**
 * A daemon with one kind of answer rewritten on the way out.
 *
 * Some things a daemon says are facts about **the machine it is running on** — which vendors it
 * found on `PATH`, which `(vendor, mode)` pairs it can serve, why it cannot serve one. A spec about
 * how the *client* reacts to those answers cannot get them by choosing a machine, and a daemon knob
 * for it would be a production switch that exists only to lie. So the substitution happens on the
 * wire, one message type wide, and everything else reaches the real daemon untouched.
 *
 * `rewrite` receives each daemon-to-client message and returns the one to deliver, or `null` to
 * deliver nothing — which is how a daemon **older than the field** is modelled: it answers the
 * command with silence rather than with an empty advertisement.
 *
 * Binary frames pass through unread.
 *
 * # {@link InterceptingProxy.hold}, and why *withholding* belongs in a test seam at all
 *
 * The other thing a proxy can do that no daemon knob should is **stop delivering to one viewer**.
 * `emit_session_event` fans out over a session's subscribers and orders nothing, so a spec about
 * two viewers can only ever observe *whichever* order the scheduler happened to produce — which is
 * why races of that shape (#250, #201, #109, #218) show up once in CI and pass on identical code.
 *
 * `hold()` makes that order the caller's to choose: the held viewer receives **nothing at all**
 * until `release()`, so "the direct viewer has it and the held one does not" is true by
 * construction rather than by winning a 400 ms head start. A wall-clock delay was the first
 * attempt and was rejected for exactly that reason — it makes the demonstration of a race depend
 * on a race, which on a loaded runner is the same bug one layer down.
 *
 * Withholding applies to daemon-to-client frames only, text and binary alike, and the queue is
 * strictly serial, so on release the client sees its stream in the order the daemon produced it.
 * Commands travel upstream untouched.
 */
export interface InterceptingProxy {
  url: string;
  /**
   * Every command the client put on the wire, in order.
   *
   * The **request** rather than its effect, and the difference is not academic: an assertion that a
   * chat spawn produced an `sdk` session cannot distinguish "no mode was sent" from "a mode was sent
   * and the daemon happened to resolve the same adapter". Only the args say which.
   */
  commands(): Record<string, unknown>[];
  /**
   * Stop delivering daemon-to-client frames, queueing them in order.
   *
   * Idempotent. **A proxy closed while holding drops what it holds** — the socket is gone, so
   * there is nowhere to put it. Release before teardown if the frames matter.
   */
  hold(): void;
  /** Deliver everything queued since {@link InterceptingProxy.hold}, in order, and resume. */
  release(): void;
  close(): Promise<void>;
}

export async function interceptingProxy(
  target: string,
  rewrite: (message: Record<string, unknown>) => Record<string, unknown> | null = (m) => m,
): Promise<InterceptingProxy> {
  // Imported here rather than at module scope: `ws` is a devDependency, and the suites that never
  // proxy anything should not need it resolvable.
  const { WebSocketServer, WebSocket: NodeWebSocket } = await import("ws");
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((ready) => server.once("listening", ready));
  const sockets = new Set<{ close(): void }>();
  const commands: Record<string, unknown>[] = [];
  /*
    One flag for the whole proxy, and one flush list, because `hold` is a property of the *link* a
    client was pointed at rather than of a socket: a client that reconnects mid-hold is still the
    viewer being withheld from, and a per-socket flag would silently release it.

    No timers anywhere. Nothing here is scheduled, so nothing can fire into a later test, arrive
    out of order, or accumulate latency across a burst — the whole class of defect a delay-based
    version had.
  */
  let held = false;
  const flushes: (() => void)[] = [];

  server.on("connection", (downstream) => {
    const upstream = new NodeWebSocket(target);
    sockets.add(downstream);
    sockets.add(upstream);
    const queued: { data: Buffer | string; isBinary: boolean }[] = [];
    let live = false;
    let open = true;
    // Text and binary go through the *same* queue: a binary frame sent straight out while a text
    // frame was being withheld would reorder the daemon's stream, which is the one thing a link
    // may not do.
    const withheld: { data: string | Buffer; binary: boolean }[] = [];
    const sendNow = (data: string | Buffer, binary: boolean) => {
      if (open) downstream.send(data, { binary });
    };
    const deliver = (data: string | Buffer, binary: boolean) => {
      if (held) withheld.push({ data, binary });
      else sendNow(data, binary);
    };
    flushes.push(() => {
      for (const frame of withheld.splice(0)) sendNow(frame.data, frame.binary);
    });
    upstream.on("open", () => {
      live = true;
      for (const frame of queued.splice(0)) upstream.send(frame.data, { binary: frame.isBinary });
    });
    downstream.on("message", (raw: Buffer, isBinary: boolean) => {
      let data: Buffer | string = raw;
      if (!isBinary) {
        const command = JSON.parse(raw.toString()) as Record<string, unknown>;
        // Recorded as the client sent it: an assertion on the wire is about the app, not this hop.
        commands.push(command);
        /*
          The one thing this hop adds (#746): a page served into plain Chromium has no desktop host
          to hand it the loopback token, so its hello arrives without one and the daemon - which
          requires it by default - would drop everything after. The proxy stands in for the host,
          for the daemon this harness started and nothing else. The token path itself is proven
          where it lives: `cadre_loopback_token` in the shell, and the controller's own dial in the
          vitest suites that hand it `loopbackTokenOf`.
        */
        const token = loopbackTokens.get(target);
        if (command.type === "client.hello" && command.token === undefined && token !== undefined) {
          data = JSON.stringify({ ...command, token });
        }
      }
      // The flag travels with the frame: `ws` sends a Buffer as *binary* unless told otherwise, and
      // a text command replayed as bytes is dropped by the daemon's frame decoder.
      if (live) upstream.send(data, { binary: isBinary });
      else queued.push({ data, isBinary });
    });
    upstream.on("message", (data: Buffer, isBinary: boolean) => {
      if (isBinary) {
        deliver(data, true);
        return;
      }
      const replacement = rewrite(JSON.parse(data.toString()) as Record<string, unknown>);
      if (replacement !== null) deliver(JSON.stringify(replacement), false);
    });
    const bothDown = () => {
      open = false;
      downstream.close();
      upstream.close();
    };
    downstream.on("close", bothDown);
    upstream.on("close", bothDown);
    upstream.on("error", bothDown);
  });

  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    url: `ws://127.0.0.1:${port}`,
    commands: () => [...commands],
    hold() {
      held = true;
    },
    release() {
      held = false;
      for (const flush of flushes) flush();
    },
    async close() {
      for (const socket of sockets) socket.close();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

/**
 * A process that exists and does nothing, so a liveness entry can name a real pid.
 *
 * It may be killed by the daemon rather than by the caller — that is what a take-over does — so
 * `stop` tolerates a process that is already gone.
 *
 * # Why it is detached, which is not tidiness
 *
 * A take-over asks this process to stop and then **waits five seconds for it to disappear**, testing
 * it with `kill(pid, 0)`. On POSIX that call succeeds for a *zombie*: a dead child that its parent
 * has not reaped yet still occupies a process-table entry. Left as an ordinary child of the test
 * runner, this process's death would therefore become visible to the daemon only once the runner's
 * own event loop got round to reaping it — so a busy runner could hold it "alive" past the deadline
 * and the daemon would refuse a take-over that had in fact worked. That is a property of the
 * *fixture*, not of the product: a real occupant is a CLI somebody started in a terminal, parented
 * by their shell, not by cadred and not by this suite.
 *
 * `detached` plus `unref` reparents it to init the moment it dies, which reaps it immediately and
 * makes "gone" observable the instant it is true. It also stops this process from being a handle
 * that keeps the runner alive.
 */
export function idleProcess(): { pid: number; alive(): boolean; stop(): void } {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
    detached: true,
  });
  child.unref();
  const pid = child.pid ?? 0;
  return {
    pid,
    alive() {
      if (pid === 0) return false;
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    },
    stop() {
      try {
        child.kill();
      } catch {
        // Already gone: the daemon stopped it, which is the case worth not failing on.
      }
    },
  };
}
