import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SessionOccupant, Vendor } from "@cadre/protocol";
import type { LivenessProbe, RegistrySnapshot } from "./liveness.js";

/**
 * Liveness for Codex, from `~/.codex/thread-writer-locks/<threadId>.lock`.
 *
 * **This exists because "Codex publishes nothing" turned out to be false, and the consequence of
 * believing it was severe**: with no signal, every Codex conversation reads `occupied` forever under
 * the cautious rule, so none is ever awakenable — strictly worse than the read-only mirror it
 * replaced. Cautious-on-unknown is right for a *transient* gap and wrong as a permanent state.
 *
 * Measured on `codex-cli 0.147.0`, 2026-08-12, by running one `codex exec` and sampling the
 * directory every 3s:
 *
 * - two lock files at rest, against **730** rollout files in `~/.codex/sessions` — so they are not
 *   accumulated residue, they are cleaned up;
 * - a third appeared within 3s of the run starting, and was **gone by 9s**, before the process
 *   itself exited (4 processes at 9s, 3 at 12s);
 * - the surviving pair are real: one is dated to the minute a still-running `codex.exe` started.
 *
 * So the file's *existence* means a writer holds that thread. Two limits follow, and both are
 * reported rather than smoothed over:
 *
 * 1. **It names no pid**, so an occupant here is `unnamed`: CADRE can say something is running the
 *    conversation and cannot offer to stop it by name. (Codex's own command lines carry no thread
 *    id either — measured: `codex mcp-server -c …` — so process enumeration cannot supply one.)
 * 2. **The lock covers the writing window, not the process lifetime.** `codex exec` released it
 *    while still alive. Interactive sessions appear to hold it throughout, but this is an
 *    undocumented internal and absence stays a *default* rather than a conclusion — the same rule
 *    Claude's registry gets, backed by the same divergence detection.
 *
 * The file-lock route was tried first and measured dead: the `.lock` files hold no OS lock this can
 * observe — they open `r+` and even rename successfully while their session is live — so presence,
 * not lock acquisition, is the signal.
 */
export class CodexLiveness implements LivenessProbe {
  private readonly dir: string;
  /** Starts unknown, so nothing reads `dead` before the first successful read. */
  private snapshot: RegistrySnapshot = { known: false, reason: "thread-writer locks not read yet" };

  constructor(opts: { dir?: string } = {}) {
    this.dir = opts.dir ?? join(homedir(), ".codex", "thread-writer-locks");
  }

  occupantOf(vendor: Vendor, nativeId: string): SessionOccupant | null {
    // A directory that would not read is *no signal*, which is `dead` — not a cautious `occupied`.
    if (vendor !== "codex" || !this.snapshot.known) return null;
    if (!this.snapshot.live.has(nativeId)) return null;
    return {
      // **Found**, and unnameable — not "cannot tell". The lock proves a writer holds this thread;
      // what is missing is only which process, and the copy has to keep those apart.
      kind: "unnamed",
      detail: "a codex process holds this conversation's writer lock, though CADRE cannot see which one",
    };
  }

  async refresh(): Promise<boolean> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch (err) {
      const next: RegistrySnapshot = { known: false, reason: `cannot read ${this.dir}: ${(err as Error).message}` };
      const changed = this.snapshot.known;
      this.snapshot = next;
      return changed;
    }
    const live = new Map<string, { pid: number; sessionId: string }>();
    for (const name of names) {
      // `.coordination.lock` is the directory's own guard, not a thread. A dotfile can never be a
      // thread id, so this excludes it without hard-coding the name.
      if (!name.endsWith(".lock") || name.startsWith(".")) continue;
      const threadId = name.slice(0, -".lock".length);
      // `pid` is a required field of the shared snapshot shape and Codex publishes none. 0 is used
      // rather than a real-looking number so nothing can mistake it for something to signal; the
      // occupant this produces is `unnamed` and carries no pid at all.
      live.set(threadId, { pid: 0, sessionId: threadId });
    }
    const before = this.snapshot;
    this.snapshot = { known: true, live };
    if (!before.known || before.live.size !== live.size) return true;
    for (const id of live.keys()) if (!before.live.has(id)) return true;
    return false;
  }

  async stop(vendor: Vendor, occupant: SessionOccupant): Promise<string | null> {
    // Deliberately refuses rather than guessing. Stopping requires naming, and every `codex.exe`
    // command line measured carries no thread id — so the only way to "stop it" would be to kill a
    // process picked by vendor name, which could be any of the user's other sessions.
    void vendor; void occupant;
    return "CADRE can see that a codex process holds this conversation but cannot tell which one, "
      + "so it will not stop it for you — close that codex session and try again";
  }
}

/** Dispatch to the probe that owns a vendor. Refreshes all of them; the roster spans vendors. */
export class VendorLiveness implements LivenessProbe {
  constructor(private readonly probes: Partial<Record<Vendor, LivenessProbe>>) {}

  occupantOf(vendor: Vendor, nativeId: string): SessionOccupant | null {
    // No probe for a vendor is no signal, which is `dead`. Blocking every session of an
    // unprobed vendor forever would be caution with no recourse, and §6 is what covers the risk.
    return this.probes[vendor]?.occupantOf(vendor, nativeId) ?? null;
  }

  async refresh(): Promise<boolean> {
    const results = await Promise.all(Object.values(this.probes).map((p) => p.refresh()));
    return results.some(Boolean);
  }

  async stop(vendor: Vendor, occupant: SessionOccupant): Promise<string | null> {
    const probe = this.probes[vendor];
    if (probe === undefined) return `this daemon cannot stop a ${vendor} process`;
    return await probe.stop(vendor, occupant);
  }
}
