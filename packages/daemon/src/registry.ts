import type { AgentAdapter } from "@cadre/adapter";
import type { MachineCapability, SessionMode, Vendor } from "@cadre/protocol";

const DEFAULT_ADAPTER_BY_VENDOR: Record<Vendor, string> = {
  claude: "claude",
  codex: "codex-app-server",
};

/** An adapter with no declared mode is an `sdk` one — every adapter shipped before the split. */
function modeOf(adapter: AgentAdapter): SessionMode {
  return adapter.capabilities.mode ?? "sdk";
}

export class AdapterRegistry {
  private readonly byId = new Map<string, AgentAdapter>();

  register(adapter: AgentAdapter): void {
    this.byId.set(adapter.id, adapter);
  }

  availableVendors(): Vendor[] {
    return [...new Set([...this.byId.values()].map((a) => a.vendor))].sort();
  }

  resolve(vendor: Vendor, adapterId?: string): AgentAdapter | undefined {
    const id = adapterId ?? DEFAULT_ADAPTER_BY_VENDOR[vendor];
    return this.byId.get(id);
  }

  /**
   * Every `(vendor, mode)` this daemon can actually execute, deduplicated and sorted — what
   * `daemon.info.result` and `uplink.hello` advertise so a spawn surface stops guessing.
   *
   * Derived from the registered adapters rather than from a table, which is the point: a daemon whose
   * `node-pty` failed to load registers no PTY adapter, and this is then the only signal that says so
   * *before* the user picks a mode. `capabilities: Vendor[]` cannot express it — the two daemons look
   * identical there — and no client-side constant can know it.
   *
   * Sorted so the advertisement is stable across restarts and registration order: a client diffing
   * machine records must not see a change because a map iterated differently.
   */
  availableAdapters(): MachineCapability[] {
    const seen = new Map<string, MachineCapability>();
    for (const adapter of this.byId.values()) {
      const entry = { vendor: adapter.vendor, mode: modeOf(adapter) };
      seen.set(`${entry.vendor}:${entry.mode}`, entry);
    }
    return [...seen.values()].sort((a, b) => a.vendor.localeCompare(b.vendor) || a.mode.localeCompare(b.mode));
  }

  /** The modes this registry can execute for a vendor, sorted. Used to explain a refusal. */
  modesFor(vendor: Vendor): SessionMode[] {
    return [...new Set([...this.byId.values()].filter((a) => a.vendor === vendor).map(modeOf))].sort();
  }

  /**
   * The adapter that can execute `mode` for `vendor` — the resolution a rebind needs (design §4.1 T1).
   *
   * **Mode has to be part of resolution, not a label checked afterwards.** `resolve` keys on
   * `(vendor, adapterId)`, and a session bound in `sdk` mode carries no `adapterId` at all, so a
   * `mode: "pty"` rebind resolved that way returns the *sdk* adapter and then either refuses a mode
   * the daemon can in fact execute, or — worse — restarts the sdk adapter while recording `pty`,
   * making the summary and the durable binding row disagree with the running process.
   *
   * A pinned `adapterId` still wins when it can do the job: it is how a caller chooses between two
   * adapters for one vendor. When it cannot, it is *ignored* rather than fatal, because the pin names
   * a default adapter for the conversation and not the mode this particular rebind is asking for.
   * With several candidates, registration order decides.
   */
  resolveForMode(vendor: Vendor, mode: SessionMode, adapterId?: string): AgentAdapter | undefined {
    if (adapterId !== undefined) {
      const pinned = this.byId.get(adapterId);
      if (pinned !== undefined && pinned.vendor === vendor && modeOf(pinned) === mode) return pinned;
    }
    for (const adapter of this.byId.values()) {
      if (adapter.vendor === vendor && modeOf(adapter) === mode) return adapter;
    }
    return undefined;
  }
}
