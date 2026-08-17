import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { uptime as osUptime } from "node:os";
import { dirname } from "node:path";
import { killProcessTree } from "../adapter/index.js";

/**
 * The crash case: shells whose daemon died without closing them
 * (`docs/superpowers/specs/2026-08-12-plain-shell-terminal-design.md` §5).
 *
 * The contract is that **all shells die with `cadred`**, and `stopAll` keeps it on every ordinary
 * exit. It cannot keep it on a `SIGKILL`, a power cut or a crash, and the pty master going away does
 * not kill the child on either platform — so without a record on disk a crashed daemon leaves a
 * `cmd.exe` or a `bash` running for every panel that was open, with no one able to name them.
 *
 * This is that record, and it is deliberately the smallest one that can be acted on safely.
 */

export interface ShellProcessRecord {
  terminalId: string;
  pid: number;
  /** The program launched, checked against the live process before anything is killed. */
  image: string;
  /** Epoch ms of the machine's boot when this was written. See {@link ShellProcessRegistry.reconcile}. */
  bootedAt: number;
  startedAt: string;
}

export interface ShellProcessRegistryDeps {
  readFile?: (path: string) => string;
  writeFile?: (path: string, contents: string) => void;
  isAlive?: (pid: number) => boolean;
  /** Does the live process with this pid look like the shell we recorded? See {@link imageMatches}. */
  matchesImage?: (pid: number, image: string) => boolean;
  kill?: (pid: number) => void;
  bootedAt?: () => number;
}

function defaultIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means it exists and belongs to somebody else — which is exactly the case where killing
    // it would be wrong, and where {@link imageMatches} is about to say so anyway.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Does the process now holding this pid look like the shell that was recorded?
 *
 * **The guard that makes startup cleanup safe to perform rather than merely to log.** Pids are
 * reused; a record naming pid 4242 may, after a crash, name somebody's editor. `live_session`
 * (§2.2, §3.3) accepts that hazard because what it drives is a *refusal*. This drives a **kill**, so
 * the same hazard is not acceptable and a second, cheap check is worth a subprocess at startup: the
 * image name. It does not make reuse impossible — two `cmd.exe` are indistinguishable this way — but
 * it removes every collision with a process that is not a shell at all, which is the population that
 * matters.
 *
 * Failure is "does not match": a probe that could not run must not authorize a kill.
 *
 * **Compared exactly, never as a substring**, and that is not pedantry: a recorded `/bin/sh` is a
 * substring of `ssh`, of `zsh`, and of `bash`, so a substring test would authorize killing an SSH
 * session that happened to inherit the pid. The comparison is on the *basename* — the recorded value
 * may be an absolute path (`C:\Windows\System32\cmd.exe`) while the probe reports a bare image name.
 *
 * **What this still cannot rule out**, stated rather than implied: a pid reused *within one boot* by
 * a process with the same image — a second `cmd.exe` inheriting the number. Removing that needs a
 * durable OS-level ownership marker (a job object on Windows, a cgroup on Linux) or a process
 * start-time comparison, neither of which Node exposes portably. It is the same hazard §3.3 records
 * for `live_session`, narrowed as far as a cheap probe can narrow it.
 */
export function imageMatches(pid: number, image: string, run = spawnSync): boolean {
  const wanted = basenameOf(image).toLowerCase();
  if (wanted === "") return false;
  try {
    const result = process.platform === "win32"
      ? run("tasklist", ["/FI", `PID eq ${pid}`, "/NH", "/FO", "CSV"], { encoding: "utf8", windowsHide: true })
      : run("ps", ["-p", String(pid), "-o", "comm="], { encoding: "utf8" });
    const out = typeof result.stdout === "string" ? result.stdout : "";
    if (out.trim() === "") return false;
    return reportedImages(out).some((name) => name === wanted);
  } catch {
    return false;
  }
}

/**
 * The image name(s) a probe reported, lower-cased and reduced to basenames.
 *
 * `tasklist /FO CSV /NH` answers `"cmd.exe","4242",…`, so the image is the first quoted field of
 * each line. `ps -o comm=` answers one bare name (or path, on some systems) per line. Both are
 * parsed rather than searched, because searching is what makes `sh` match `ssh`.
 */
function reportedImages(out: string): string[] {
  const names: string[] = [];
  for (const line of out.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const csv = /^"([^"]*)"/.exec(trimmed);
    names.push(basenameOf(csv === null ? trimmed : csv[1] as string).toLowerCase());
  }
  return names;
}

function basenameOf(image: string): string {
  const parts = image.split(/[\\/]/);
  return parts[parts.length - 1] ?? "";
}

export class ShellProcessRegistry {
  private readonly records = new Map<string, ShellProcessRecord>();
  private readonly readFile: (path: string) => string;
  private readonly writeFile: (path: string, contents: string) => void;
  private readonly isAlive: (pid: number) => boolean;
  private readonly matchesImage: (pid: number, image: string) => boolean;
  private readonly kill: (pid: number) => void;
  private readonly bootedAt: () => number;

  constructor(private readonly path: string, deps: ShellProcessRegistryDeps = {}) {
    this.readFile = deps.readFile ?? ((p) => readFileSync(p, "utf8"));
    this.writeFile = deps.writeFile ?? ((p, contents) => {
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, contents, "utf8");
    });
    this.isAlive = deps.isAlive ?? defaultIsAlive;
    this.matchesImage = deps.matchesImage ?? ((pid, image) => imageMatches(pid, image));
    this.kill = deps.kill ?? ((pid) => killProcessTree(pid, "SIGKILL", true));
    // Same derivation as `SessionManager.bootedAt`: `os.uptime()` is seconds since boot, so boot time
    // is now minus that. It drifts by about a second, and every comparison here has a far wider
    // margin than that.
    this.bootedAt = deps.bootedAt ?? (() => Date.now() - osUptime() * 1000);
  }

  add(record: Omit<ShellProcessRecord, "bootedAt">): void {
    this.records.set(record.terminalId, { ...record, bootedAt: this.bootedAt() });
    this.persist();
  }

  remove(terminalId: string): void {
    if (!this.records.delete(terminalId)) return;
    this.persist();
  }

  /**
   * Kill whatever a previous daemon left running, and return what was killed.
   *
   * Three gates, each removing a different way this could kill the wrong thing:
   *
   * - **The machine must not have rebooted.** Nothing survives a reboot, so a record written before
   *   one names a pid that is certainly somebody else's. A minute of slack absorbs the drift in both
   *   `os.uptime()` readings.
   * - **The pid must be alive**, or there is nothing to do.
   * - **The image must match**, which is what stops a reused pid being killed. See
   *   {@link imageMatches}.
   *
   * Never throws: a metadata read must not stop a daemon from serving. The file is rewritten
   * afterwards either way, so a record that could not be acted on is not retried forever.
   */
  reconcile(): ShellProcessRecord[] {
    let stored: ShellProcessRecord[];
    try {
      const parsed: unknown = JSON.parse(this.readFile(this.path));
      stored = Array.isArray(parsed) ? parsed as ShellProcessRecord[] : [];
    } catch {
      return [];
    }
    const bootedAt = this.bootedAt();
    const killed: ShellProcessRecord[] = [];
    for (const record of stored) {
      if (typeof record?.pid !== "number" || typeof record?.image !== "string") continue;
      if (Math.abs((record.bootedAt ?? 0) - bootedAt) > 60_000) continue;
      if (!this.isAlive(record.pid)) continue;
      if (!this.matchesImage(record.pid, record.image)) continue;
      this.kill(record.pid);
      killed.push(record);
    }
    this.persist();
    return killed;
  }

  private persist(): void {
    try {
      this.writeFile(this.path, JSON.stringify([...this.records.values()]));
    } catch {
      // A daemon that cannot write this still runs terminals correctly; what it loses is the ability
      // to clean up after a crash. Failing the open instead would trade a rare leak for a common
      // outage.
    }
  }
}
