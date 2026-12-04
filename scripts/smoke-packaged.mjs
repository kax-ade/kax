#!/usr/bin/env node
/**
 * Launch the packaged app, prove the daemon answers, and close it.
 *
 * # What this is for
 *
 * Issue #754: "a packaged-app smoke on all three platforms after each release build". A build that
 * succeeds is not an app that runs — the failure mode this exists for is Tauri's own
 * `bundle.externalBin` (the `cadre` sidecar) landing next to the app on two platforms and in a
 * `Resources/` directory nested one level deeper on the third, or an unsigned macOS bundle being
 * killed by Gatekeeper before it draws anything.
 *
 * # What it checks, and why each one
 *
 * 1. **The app starts and stays up.** Killed at once, it never gets past Gatekeeper's quarantine
 *    check; that is the failure `docs/install.md`'s override exists to work around.
 * 2. **A daemon comes up and answers `daemon.info`.** The app starts one itself through the
 *    sidecar, so this is a real end-to-end path: the bundled binary is executable, it is where the
 *    app looks for it, and it can bind a loopback socket and speak the protocol. Its `stateDir` is
 *    asserted to be the fresh `CADRE_CONFIG_DIR` this script handed the app - a daemon some
 *    *other* process left behind would answer the probe and prove nothing about this bundle.
 *    (Not `startedBy`: the app starts its daemon through `cadre daemon start`, which reports
 *    `cli`.)
 * 3. **The daemon's own `logFile` exists.** A daemon that cannot write its log is one that will
 *    fail later, in a user's hands, in a way nobody can diagnose.
 * 4. **The daemon did not disable Claude for a missing host** (#1366). The installer must carry
 *    `claude-host/host.mjs`; without it the daemon advertises Claude as unavailable, naming the
 *    script, and this is the check that catches a published release that lost it.
 * 5. **The daemon process exits on request.** Closing its listener and removing its lock can
 *    both happen before its process exits.
 *
 * # What it deliberately does not check
 *
 * The window's contents. Driving the webview needs CDP on Windows and `tauri-driver` with a
 * second harness on macOS and Linux; `installer.yml` records what was measured about that. This
 * script is the half that works identically on all three without another driver, and the window
 * is covered by `pnpm --filter @cadre/client test:packaged` where a driver exists.
 *
 * # Usage
 *
 *     node scripts/smoke-packaged.mjs --app <path to the executable> [--cli <path to its cadre>]
 *
 * Exit 0 means the app started, a daemon the app started answered, and both were shut down clean.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** How long the app gets to produce an answering daemon. Generous: a first run on macOS is slow. */
const DAEMON_DEADLINE_MS = 90_000;
/** Between probes. */
const POLL_MS = 500;
/** How long a killed app gets to actually exit before it is killed harder. */
const SHUTDOWN_GRACE_MS = 5_000;

/** Set once the app is launched, so that every failure after that point cleans up after itself. */
let cleanup = async () => {};

async function fail(message) {
  console.error(`smoke-packaged: ${message}`);
  try {
    await cleanup();
  } catch (error) {
    console.error("smoke-packaged: cleanup failed", error);
  }
  process.exit(1);
}

function arg(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

/**
 * The `cadre` binary the app should have shipped, found the way `paths.rs` finds it: beside the
 * app on Windows and Linux, and in `Contents/Resources` in a macOS `.app`. Reported rather than
 * asserted here — the daemon answering is what proves the sidecar was reachable, and a path this
 * script guessed wrong about would be a false alarm.
 */
function sidecarCandidates(appPath) {
  // An AppImage runs from a mount, so nothing sits beside the file; the workflow extracts it and
  // names the CLI inside explicitly.
  const explicit = arg("--cli");
  if (explicit) return [explicit];
  const candidates = [join(appPath, "..", process.platform === "win32" ? "cadre.exe" : "cadre")];
  if (process.platform === "darwin") {
    candidates.push(join(appPath, "..", "..", "Resources", "cadre"));
  }
  return candidates;
}

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

async function daemonProcess(pid) {
  const windows = process.platform === "win32";
  // A start timestamp detects PID reuse. Unix reports zombies separately in the state field.
  const command = windows ? "powershell.exe" : "ps";
  const args = windows
    ? ["-NoProfile", "-NonInteractive", "-Command",
      `$p = Get-CimInstance -ClassName Win32_Process -Filter 'ProcessId = ${pid}' -ErrorAction Stop; ` +
      "if ($p) { $p.CreationDate.ToUniversalTime().Ticks }"]
    : ["-p", String(pid), "-o", "stat=", "-o", "lstart="];
  const probe = spawnSync(command, args, {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
    timeout: SHUTDOWN_GRACE_MS,
    windowsHide: true,
  });
  const output = probe.stdout?.trim();
  const stderr = probe.stderr?.trim();
  if (probe.status === (windows ? 0 : 1) && !output && !stderr) return;
  if (probe.status === 0 && !stderr) {
    if (windows && /^\d+$/.test(output)) return { state: "running", startedAt: output };
    const match = !windows && output?.match(/^(\S+)\s+(.+)$/);
    if (match) return { state: match[1], startedAt: match[2] };
  }
  await fail(`could not inspect daemon pid ${pid}: ${probe.error?.message || stderr || output || probe.status}`);
}

function processExited(snapshot) {
  return !snapshot || /^[XZ]/.test(snapshot.state);
}

const appPath = arg("--app");
if (!appPath) await fail("--app is required: the absolute path to the packaged executable");
if (!existsSync(appPath)) await fail(`no app at ${appPath}`);
if (process.platform !== "win32") {
  const mode = statSync(appPath).mode;
  if ((mode & 0o111) === 0) {
    await fail(`${appPath} is not executable (mode ${mode.toString(8)}) - the bundle lost its bit`);
  }
}

// The app always asks for the default port, so a machine where something already listens there
// would hand this script a daemon it did not start (or a conflict). Refuse up front: this smoke is
// for a clean, ephemeral runner, never a developer's machine or a shared self-hosted one.
const DEFAULT_PORT = 7878;
{
  const { createServer } = await import("node:net");
  const free = await new Promise((done) => {
    const server = createServer();
    server.once("error", () => done(false));
    server.listen(DEFAULT_PORT, "127.0.0.1", () => server.close(() => done(true)));
  });
  if (!free) {
    await fail(
      `127.0.0.1:${DEFAULT_PORT} is already in use. Run this on a clean runner; it must not share a ` +
        `machine with another CADRE daemon.`,
    );
  }
}

console.log(`smoke-packaged: launching ${appPath} on ${process.platform}/${process.arch}`);
for (const candidate of sidecarCandidates(appPath)) {
  console.log(`  sidecar candidate: ${candidate} ${existsSync(candidate) ? "(present)" : "(absent)"}`);
}

// `CADRE_CONFIG_DIR` into a temp directory, so this cannot disturb a real profile and a probe
// cannot be answered by a daemon a developer already has running. It is inherited by the daemon
// the app spawns, which is what makes that isolation hold on the daemon side too.
const configDir = join(tmpdir(), `cadre-smoke-${process.pid}`);
rmSync(configDir, { recursive: true, force: true });

const app = spawn(appPath, [], {
  // `CADRE_CLAUDE_HOST` is dropped: a runner that had one would let the daemon find a host this
  // installer did not ship, and the #1366 check below would pass for the wrong reason.
  env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "CADRE_CLAUDE_HOST")), CADRE_CONFIG_DIR: configDir },
  stdio: ["ignore", "pipe", "pipe"],
  detached: process.platform !== "win32",
});
let appOutput = "";
app.stdout?.on("data", (chunk) => {
  appOutput += chunk;
});
app.stderr?.on("data", (chunk) => {
  appOutput += chunk;
});
let exited = null;
app.on("exit", (code, signal) => {
  exited = `code ${code}${signal ? ` signal ${signal}` : ""}`;
});

/** Signal the app and everything it started. On Unix it leads its own process group (`detached`). */
function signalApp(signal) {
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(app.pid), "/T", "/F"]);
    } else {
      process.kill(-app.pid, signal);
    }
  } catch {
    // Already gone.
  }
}

/** Stop the app (and, best effort, the daemon), then remove the scratch profile. Idempotent. */
let cleanedUp = false;
cleanup = async () => {
  if (cleanedUp) return;
  cleanedUp = true;
  const cli = sidecarCandidates(appPath).find((candidate) => existsSync(candidate));
  if (cli) spawnSync(cli, ["daemon", "stop", "--state-dir", configDir], { timeout: 30_000 });
  if (exited === null) {
    signalApp("SIGTERM");
    const until = Date.now() + SHUTDOWN_GRACE_MS;
    while (exited === null && Date.now() < until) await sleep(100);
    if (exited === null) {
      signalApp("SIGKILL");
      const killDeadline = Date.now() + SHUTDOWN_GRACE_MS;
      while (exited === null && Date.now() < killDeadline) await sleep(100);
      if (exited === null) throw new Error("the packaged app did not exit after being killed");
    }
  }
  // Windows can briefly keep the scratch directory busy after the app exits.
  await rm(configDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
};

/**
 * Wait for the app to write a lock record naming a live daemon, then ask the **bundled CLI** about
 * it — not the app's own window, and not a socket this script opens itself. Using the shipped
 * `cadre` binary is what makes this a packaged test rather than a protocol test.
 */
async function waitForDaemon() {
  const until = Date.now() + DAEMON_DEADLINE_MS;
  let last = "no lock record yet";
  while (Date.now() < until) {
    if (exited !== null) {
      await fail(`the app exited (${exited}) before any daemon answered\n${appOutput.trim()}`);
    }
    const lock = join(configDir, "daemon.lock");
    if (existsSync(lock)) {
      let record = null;
      try {
        record = JSON.parse(readFileSync(lock, "utf8"));
      } catch (error) {
        last = `the lock record is not JSON: ${error}`;
      }
      if (record?.pid) {
        const cli = sidecarCandidates(appPath).find((candidate) => existsSync(candidate));
        if (!cli) {
          await fail(
            `a daemon is running (pid ${record.pid}) but no packaged CLI was found beside the app; ` +
              `bundle.externalBin did not land it. Looked at: ${sidecarCandidates(appPath).join(", ")}`,
          );
        }
        const probe = spawnSync(cli, ["daemon", "status", "--json", "--state-dir", configDir], {
          encoding: "utf8",
          timeout: 30_000,
        });
        if (probe.status === 0) {
          try {
            const status = JSON.parse(probe.stdout);
            if (status?.state === "running" && status.info) return { cli, info: status.info };
            last = `the CLI answered state=${status?.state ?? "(none)"}`;
          } catch {
            last = `the CLI's --json body did not parse: ${probe.stdout?.slice(0, 400)}`;
          }
        } else {
          last = `the CLI exited ${probe.status}: ${(probe.stderr ?? probe.stdout ?? "").slice(0, 400)}`;
        }
      }
    }
    await sleep(POLL_MS);
  }
  await fail(`no daemon answered within ${DAEMON_DEADLINE_MS / 1000}s; last: ${last}\n${appOutput.trim()}`);
}

const { cli, info } = await waitForDaemon();

/** Both sides through `realpath`: macOS's temp dir is `/var/...`, which is `/private/var/...`. */
function samePath(a, b) {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}
if (!info.stateDir || !samePath(info.stateDir, configDir)) {
  await fail(
    `the daemon answering uses state dir ${info.stateDir}, not ${configDir}, so it is not the one ` +
      `this app started. A leftover daemon proves nothing about this bundle.`,
  );
}
if (!info.cadreVersion) await fail("daemon.info carried no cadreVersion");
if (!Number.isSafeInteger(info.pid) || info.pid <= 0) await fail(`daemon.info carried invalid pid ${info.pid}`);
const daemon = await daemonProcess(info.pid);
if (processExited(daemon)) await fail(`daemon.info named pid ${info.pid}, which has already exited`);
if (!info.logFile || !existsSync(info.logFile)) {
  await fail(`the daemon's logFile (${info.logFile}) does not exist - it cannot be logging`);
}

// The Claude host ships in every installer (#1366). A hosted runner has no `claude` CLI, so this
// cannot ask for `claude` in `capabilities`; what it can ask is that the daemon did not refuse
// Claude for want of the host, which is the refusal 0.2.20 to 0.2.22 shipped with.
const hostMissing = (info.unavailable ?? []).find(
  (entry) => entry.vendor === "claude" && /Claude host script was not found/.test(entry.reason ?? ""),
);
if (hostMissing) {
  await fail(`this build shipped without the Claude host, so the daemon disabled Claude: ${hostMissing.reason}`);
}
// And the file itself, where the resource layout is known: beside the executable on Windows, in
// `Contents/Resources` on macOS. The daemon's reason alone can be masked by another refusal (a
// provider turned off answers first), so the file is the direct evidence. Linux runs an extracted
// AppImage whose layout this script does not assume; the daemon check above covers it.
const hostCandidates = process.platform === "win32"
  ? [join(appPath, "..", "claude-host", "host.mjs")]
  : process.platform === "darwin"
    ? [join(appPath, "..", "..", "Resources", "claude-host", "host.mjs")]
    : [];
if (hostCandidates.length > 0 && !hostCandidates.some((path) => existsSync(path) && statSync(path).size > 0)) {
  await fail(`the installer shipped no Claude host (#1366); looked at ${hostCandidates.join(", ")}`);
}

console.log(
  `smoke-packaged: ok - ${info.cadreVersion}, pid ${info.pid}, port ${info.port}, ` +
    `startedBy ${info.startedBy}, log ${info.logFile}`,
);
console.log(`  packaged CLI: ${cli}`);

// The daemon must also stop on request: a bundle whose daemon cannot be stopped is one an update
// or an uninstall cannot replace.
const stop = spawnSync(cli, ["daemon", "stop", "--state-dir", configDir], {
  encoding: "utf8",
  timeout: 30_000,
});
if (stop.status !== 0) {
  await fail(`\`cadre daemon stop\` exited ${stop.status}: ${(stop.stderr || stop.stdout || "").slice(0, 400)}`);
}
const lock = join(configDir, "daemon.lock");
const deadline = Date.now() + SHUTDOWN_GRACE_MS;
for (;;) {
  const current = await daemonProcess(info.pid);
  const stopped = processExited(current);
  const reused = !stopped && current.startedAt !== daemon.startedAt;
  const locked = existsSync(lock);
  if ((stopped || reused) && !locked) {
    const result = reused ? "PID reused" : current ? `state ${current.state}` : "PID gone";
    console.log(`smoke-packaged: daemon pid ${info.pid} exited (${result}) and removed its lock`);
    break;
  }
  if (Date.now() >= deadline) {
    const state = stopped || reused ? "exited" : `still has state ${current.state}`;
    await fail(`daemon shutdown timed out: pid ${info.pid} ${state}, lock ${locked ? "present" : "removed"}`);
  }
  await sleep(100);
}
await cleanup();
console.log("smoke-packaged: the daemon stopped on request and the app was closed");
process.exit(0);
