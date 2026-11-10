import { describe, expect, it } from "vitest";
import { builtinProviderManifest, type MachineProvider, type ProviderProbe, type Vendor } from "@cadre/protocol";
import { vendorSelectable } from "./vendorSelectable.js";

function provider(vendor: Vendor, probe?: ProviderProbe): MachineProvider {
  return { vendor, mode: "cli", profiles: [], ...(probe === undefined ? {} : { probe }) } as MachineProvider;
}

const RUNS_CLAUDE = { capabilities: ["claude"] as Vendor[] };

describe("vendorSelectable", () => {
  it.each(["claude", "codex", "gemini"] as const)("refuses disabled %s even before capabilities refresh", (vendor) => {
    const machine = { capabilities: [vendor], plugins: [{ manifest: builtinProviderManifest(vendor), enabled: false }] };
    expect(vendorSelectable(machine, [provider(vendor, { state: "pass", route: "cli" })], vendor).selectable).toBe(false);
    machine.plugins[0]!.enabled = true;
    expect(vendorSelectable(machine, [provider(vendor, { state: "pass", route: "cli" })], vendor).selectable).toBe(true);
  });
  it("allows a vendor whose probe passed", () => {
    const verdict = vendorSelectable(RUNS_CLAUDE, [provider("claude", { state: "pass", route: "cli" })], "claude");
    expect(verdict).toEqual({ selectable: true });
  });

  it("refuses a vendor whose probe failed, and carries the vendor's own error", () => {
    const verdict = vendorSelectable(
      RUNS_CLAUDE,
      [provider("claude", { state: "fail", route: "profile", error: "401 Unauthorized" })],
      "claude",
    );
    expect(verdict).toEqual({ selectable: false, reason: "failed", detail: "401 Unauthorized" });
  });

  it("refuses a vendor while a verdict is being fetched, without calling it a fault", () => {
    for (const state of ["probing", "unprobed"] as const) {
      const verdict = vendorSelectable(RUNS_CLAUDE, [provider("claude", { state, route: "cli" })], "claude");
      expect(verdict).toEqual({ selectable: false, reason: "testing" });
    }
  });

  /**
   * **The lock-out guard**, and the reason it has a test of its own rather than a line in the one
   * above: getting this backwards does not degrade the feature, it bricks the app. Every client
   * built after the probe would disable every vendor on every daemon built before it, with no
   * control anywhere in the window able to change the answer.
   *
   * The distinguishing fact is on the wire and is not a timeout: a daemon that supports probing
   * always reports a state, so an *absent* `probe` means only "this daemon predates the feature".
   */
  it("leaves a vendor selectable when no verdict is ever coming", () => {
    // A daemon too old to probe: it reports the provider row with no `probe` at all.
    expect(vendorSelectable(RUNS_CLAUDE, [provider("claude")], "claude")).toEqual({ selectable: true });
    // And before any provider read has landed, which is silence rather than a statement — the same
    // benefit of the doubt `vendorAvailability` gives an unadvertised capability.
    expect(vendorSelectable(RUNS_CLAUDE, undefined, "claude")).toEqual({ selectable: true });
    // A state a newer daemon knows and this build does not: unreadable is not the same as bad.
    expect(
      vendorSelectable(
        RUNS_CLAUDE,
        [provider("claude", { state: "reauthenticating" as ProviderProbe["state"], route: "cli" })],
        "claude",
      ),
    ).toEqual({ selectable: true });
  });

  /**
   * The two questions compose, and launchability answers first: a machine with no Codex has nothing
   * to probe, so reporting it as "testing" would send the reader to wait for a verdict that cannot
   * exist.
   */
  it("reports a missing CLI as a missing CLI rather than as an unverified one", () => {
    const machine = { capabilities: ["claude"] as Vendor[], unavailable: [{ vendor: "codex" as Vendor, reason: "not found on PATH" }] };
    expect(vendorSelectable(machine, [provider("codex")], "codex")).toEqual({
      selectable: false,
      reason: "cannot-launch",
      detail: "not found on PATH",
    });
  });
});
