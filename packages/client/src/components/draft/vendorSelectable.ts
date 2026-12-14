/**
 * **May this vendor be chosen for a new chat?** — the gate the provider probe exists to feed.
 *
 * # Why this is not a widening of `vendorAvailability`
 *
 * That predicate answers *can this machine launch this vendor*, from the roster row alone, and three
 * other callers depend on exactly that question — `terminalAvailability` reads it to explain why a
 * terminal is refused, and neither it nor the spawn-mode note has a provider snapshot to hand. A
 * verdict is a second fact from a second read, so it composes with that answer here rather than
 * being smuggled into it.
 *
 * # The table, which is the whole safety argument
 *
 * | `probe` | meaning | selectable |
 * |---|---|---|
 * | `pass` | a turn against the resolved route completed | **yes** |
 * | `fail` | a turn failed | **no** — with the vendor's own error, and a Configure route |
 * | `probing` | a turn is in flight | **no**, and it says so; resolves in seconds |
 * | `unprobed` | nobody has asked yet, and something is asking | **no**, and it says so |
 * | unknown member | a newer daemon's state this build cannot read | **yes** |
 * | **absent** | this daemon predates probing | **yes** |
 *
 * The last two rows are the lock-out guard and they are load-bearing. Without them every client
 * built after this change would disable every vendor on every daemon built before it, and the
 * machine would be un-chattable with no control anywhere able to fix it — the same asymmetry
 * `vendorAvailability` already applies to an empty `capabilities` ("legitimately empty on a healthy
 * machine until `daemon.info.result` lands").
 *
 * And they are read off a **field the daemon sent**, never inferred from a timeout: a slow probe and
 * an old daemon are indistinguishable by waiting, which is exactly why `unprobed` is on the wire
 * rather than being spelled as an absence.
 */

import type { MachineProvider, Vendor } from "@kax/protocol";
import { vendorAvailability, type MachineAdvertisement } from "../terminalAvailability.js";

export interface VendorSelectable {
  selectable: boolean;
  /**
   * Why not, when not — and which kind of "not" it is, because the three read very differently to a
   * person:
   *
   * - `cannot-launch` — the machine has no such CLI. `vendorAvailability`'s answer, unchanged.
   * - `failed` — it is installed and configured, and a real turn failed. {@link detail} is the
   *   vendor's own error.
   * - `testing` — a verdict is being fetched right now. Not a fault, and never drawn as one.
   */
  reason?: "cannot-launch" | "failed" | "testing";
  /** The daemon's or the vendor's own sentence, never one composed here. */
  detail?: string;
}

const SELECTABLE: VendorSelectable = Object.freeze({ selectable: true });

/**
 * `providers` absent means **nothing has been read yet**, which is silence and gets the benefit of
 * the doubt exactly as an unadvertised capability does. A menu that disabled every vendor for the
 * one round trip before the provider read lands would flicker on every open, and a machine whose
 * read failed would be dead rather than merely undescribed.
 */
export function vendorSelectable(
  machine: MachineAdvertisement | undefined,
  providers: readonly MachineProvider[] | undefined,
  vendor: Vendor,
): VendorSelectable {
  const launchable = vendorAvailability(machine, vendor);
  if (!launchable.available) {
    return {
      selectable: false,
      reason: "cannot-launch",
      ...(launchable.detail === undefined ? {} : { detail: launchable.detail }),
    };
  }
  if (providers === undefined) return SELECTABLE;
  const probe = providers.find((entry) => entry.vendor === vendor)?.probe;
  // Absent: this daemon predates probing. See the header — this is the guard, not an oversight.
  if (probe === undefined) return SELECTABLE;
  switch (probe.state) {
    case "pass":
      return SELECTABLE;
    case "fail":
      return {
        selectable: false,
        reason: "failed",
        ...(probe.error === undefined ? {} : { detail: probe.error }),
      };
    case "probing":
    case "unprobed":
      return { selectable: false, reason: "testing" };
    default:
      // A state a newer daemon knows and this build does not. Unreadable is not the same as bad, and
      // the open enum exists precisely so this degrades rather than discarding the row.
      return SELECTABLE;
  }
}
