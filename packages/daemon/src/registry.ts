import type { AdapterAvailability, AgentAdapter } from "./adapter/index.js";
import type { MachineCapability, SessionMode, Vendor, VendorUnavailable } from "@cadre/protocol";

const DEFAULT_ADAPTER_BY_VENDOR: Record<Vendor, string> = {
  claude: "claude",
  codex: "codex-app-server",
};

/** An adapter with no declared mode is an `sdk` one — every adapter shipped before the split. */
function modeOf(adapter: AgentAdapter): SessionMode {
  return adapter.capabilities.mode ?? "sdk";
}

/** `map.set(key, value)` as an expression. */
function cache<K, V>(map: Map<K, V>, key: K, value: V): V {
  map.set(key, value);
  return value;
}

/** Stable order for an advertisement: a client diffing machine records must see registration order,
 *  and map iteration order, make no difference. */
function sortCapabilities(entries: MachineCapability[]): MachineCapability[] {
  return entries.sort((a, b) => a.vendor.localeCompare(b.vendor) || a.mode.localeCompare(b.mode));
}

/**
 * What one daemon says it can run, answered in a single pass over the adapter probes.
 *
 * The three fields are one statement, not three: `capabilities` and `unavailable` partition the
 * supported vendors, and `adapters` refines `capabilities` by mode.
 */
export interface AdapterAdvertisement {
  /** Vendors with a registered adapter *and* a program this machine can launch. */
  capabilities: Vendor[];
  /** The `(vendor, mode)` refinement of {@link capabilities}. */
  adapters: MachineCapability[];
  /** Supported vendors this machine cannot launch, with the reason — `daemon.info` only. */
  unavailable: VendorUnavailable[];
}

export class AdapterRegistry {
  private readonly byId = new Map<string, AgentAdapter>();

  register(adapter: AgentAdapter): void {
    this.byId.set(adapter.id, adapter);
  }

  /**
   * Every vendor this build has an adapter for, whether or not the machine can run it.
   *
   * The *product* fact — "CADRE knows how to drive codex" — and useless on its own as an
   * advertisement, which is exactly the mistake this pair exists to stop repeating: it was called
   * `availableVendors` and reported as what the machine can run.
   */
  supportedVendors(): Vendor[] {
    return [...new Set([...this.byId.values()].map((a) => a.vendor))].sort();
  }

  /**
   * What this daemon can run **on this machine**, in one pass over the probes.
   *
   * One method rather than three, because the three answers have to agree and because a probe is not
   * free: it is a `PATH` walk per vendor executable (`createAvailabilityProbe` in `src/adapter/internal/availability.ts`
   * memoizes the hit and deliberately re-walks the miss). Asking separately would walk it three times
   * per `daemon.info` and could, in principle, return a vendor as both runnable and not.
   *
   * A vendor is available when **any** of its adapters can run: its adapters mostly share one
   * executable, but a vendor with two adapters and one working program is a vendor this daemon can
   * spawn. An adapter that declares no probe is *unknown* rather than unavailable — a fake or a
   * transcript tailer spawns no vendor program, and silence must not become a refusal to advertise.
   */
  advertisement(): AdapterAdvertisement {
    const reasonsByVendor = new Map<Vendor, string[] | null>();
    const modes = new Map<string, MachineCapability>();
    // Adapters that drive the same program share one probe function — both Claude adapters resolve
    // the same `claude` — and a *miss* is deliberately never memoized inside the probe, so without
    // this a machine with neither CLI would walk `PATH` four times per advertisement instead of
    // twice. Keyed on the function, which is safe because two adapters can only share one when it is
    // literally the same probe: `register` keys on `adapter.id`, so two instances of one class
    // (sharing a prototype method) can never both be in a registry.
    const asked = new Map<() => AdapterAvailability, AdapterAvailability>();
    for (const adapter of this.byId.values()) {
      const probe = adapter.probe;
      const availability = probe === undefined
        ? { available: true as const }
        : asked.get(probe) ?? cache(asked, probe, probe.call(adapter));
      const known = reasonsByVendor.get(adapter.vendor);
      if (availability.available) {
        reasonsByVendor.set(adapter.vendor, null);
        const entry = { vendor: adapter.vendor, mode: modeOf(adapter) };
        modes.set(`${entry.vendor}:${entry.mode}`, entry);
      } else if (known !== null) {
        // Deduplicated: a vendor's adapters usually fail for the *same* reason (both Claude adapters
        // resolve the same `claude`), and printing it twice reads as two problems.
        const reasons = known ?? [];
        if (!reasons.includes(availability.reason)) reasons.push(availability.reason);
        reasonsByVendor.set(adapter.vendor, reasons);
      }
    }
    const capabilities: Vendor[] = [];
    const unavailable: VendorUnavailable[] = [];
    // Sorted, like `adapters` below and for the same reason: a client diffing machine records must
    // not see a change because a map iterated differently.
    for (const vendor of [...reasonsByVendor.keys()].sort()) {
      const reasons = reasonsByVendor.get(vendor);
      if (reasons === null || reasons === undefined) capabilities.push(vendor);
      else unavailable.push({ vendor, reason: reasons.join(" ") });
    }
    return { capabilities, adapters: sortCapabilities([...modes.values()]), unavailable };
  }

  /**
   * The vendors this daemon can **actually spawn**: a registered adapter whose program resolves here.
   *
   * What `daemon.info.result.capabilities` and `uplink.hello.capabilities` carry, which makes it the
   * input to the client's capability-filtered spawn picker — a picker whose whole job is to stop
   * someone choosing a machine+vendor that cannot work, and which was being fed the *supported* list.
   */
  availableVendors(): Vendor[] {
    return this.advertisement().capabilities;
  }

  /** The supported-but-unrunnable remainder, with the reason each vendor cannot run. */
  unavailableVendors(): VendorUnavailable[] {
    return this.advertisement().unavailable;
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
   * Filtered by the same probes as {@link availableVendors}, and that is the same argument one level
   * down: a machine with no Claude Code must not offer `claude/pty` either, or the mode picker refuses
   * after the choice instead of before it.
   */
  availableAdapters(): MachineCapability[] {
    return this.advertisement().adapters;
  }

  /**
   * Every `(vendor, mode)` this **build** has an adapter for, runnable here or not — the counterpart
   * of {@link supportedVendors}, and what an install check asks: "does this daemon have a PTY
   * adapter at all", separately from "is there a `claude` for it to run".
   */
  supportedAdapters(): MachineCapability[] {
    return sortCapabilities(
      [...new Map(
        [...this.byId.values()].map((adapter) => {
          const entry = { vendor: adapter.vendor, mode: modeOf(adapter) };
          return [`${entry.vendor}:${entry.mode}`, entry] as const;
        }),
      ).values()],
    );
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
