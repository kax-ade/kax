import { describe, expect, it, afterEach } from "vitest";
import type { MachinePluginStateMsg } from "@cadre/protocol";
import {
  clearAllMachinePlugins,
  clearMachinePlugins,
  hasMachinePlugins,
  isPluginContributionEnabled,
  machinePlugin,
  onMachinePluginsChanged,
  pluginContributionStatus,
  pluginRegistryListenerCount,
  resetPluginRegistry,
  setMachinePlugins,
} from "./pluginRegistry.js";

afterEach(() => {
  resetPluginRegistry();
});

function assetStudio(enabled: boolean): MachinePluginStateMsg {
  return {
    manifest: {
      id: "cadre.asset-studio",
      name: "Asset Studio",
      version: "0.1.0",
      engines: { cadre: "*" },
      permissions: ["network", "storage"],
      contributions: [
        { kind: "editor", id: "cadre.asset-studio.editor", title: "Asset Studio", entry: "editor/index.js", scope: { min: "project", max: "session" } },
      ],
    },
    enabled,
  };
}

describe("pluginRegistry", () => {
  it("revokes a blocked dependent even when its own enabled bit stays on", () => {
    setMachinePlugins("m-1", [{ ...assetStudio(true), blocked: ["Git is disabled"] }]);
    expect(pluginContributionStatus("m-1", "cadre.asset-studio", "cadre.asset-studio.editor")).toBe("disabled");
  });
  it("reports nothing enabled before any roster has been read", () => {
    expect(isPluginContributionEnabled("m-1", "cadre.asset-studio", "cadre.asset-studio.editor")).toBe(false);
    expect(machinePlugin("m-1", "cadre.asset-studio")).toBeUndefined();
  });

  /**
   * The distinction the whole tri-state exists for: "nobody has asked this machine yet" is not the
   * same answer as "this machine said no", even though both mean "do not load anything right now".
   */
  it("separates a machine that has not answered from one that answered no", () => {
    expect(pluginContributionStatus("m-1", "cadre.asset-studio", "cadre.asset-studio.editor")).toBe("unknown");
    expect(hasMachinePlugins("m-1")).toBe(false);

    setMachinePlugins("m-1", [assetStudio(false)]);
    expect(pluginContributionStatus("m-1", "cadre.asset-studio", "cadre.asset-studio.editor")).toBe("disabled");
    expect(hasMachinePlugins("m-1")).toBe(true);

    setMachinePlugins("m-1", [assetStudio(true)]);
    expect(pluginContributionStatus("m-1", "cadre.asset-studio", "cadre.asset-studio.editor")).toBe("enabled");
  });

  it("is `disabled`, not `unknown`, for a plugin or contribution missing from a roster it has read", () => {
    setMachinePlugins("m-1", []);
    expect(pluginContributionStatus("m-1", "cadre.asset-studio", "cadre.asset-studio.editor")).toBe("disabled");
    setMachinePlugins("m-1", [{ manifest: { ...assetStudio(true).manifest, contributions: [] }, enabled: true }]);
    expect(pluginContributionStatus("m-1", "cadre.asset-studio", "cadre.asset-studio.editor")).toBe("disabled");
  });

  it("keeps `unknown` scoped to the machine that has not answered", () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    expect(pluginContributionStatus("m-1", "cadre.asset-studio", "cadre.asset-studio.editor")).toBe("enabled");
    expect(pluginContributionStatus("m-2", "cadre.asset-studio", "cadre.asset-studio.editor")).toBe("unknown");
  });

  it("is enabled only once the roster says so, and only for a contribution it actually declares", () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    expect(isPluginContributionEnabled("m-1", "cadre.asset-studio", "cadre.asset-studio.editor")).toBe(true);
    expect(isPluginContributionEnabled("m-1", "cadre.asset-studio", "no-such-contribution")).toBe(false);
    expect(isPluginContributionEnabled("m-1", "no-such-plugin", "cadre.asset-studio.editor")).toBe(false);
  });

  it("is disabled once the roster says so, even though the manifest is still advertised", () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    setMachinePlugins("m-1", [assetStudio(false)]);
    expect(isPluginContributionEnabled("m-1", "cadre.asset-studio", "cadre.asset-studio.editor")).toBe(false);
    // Disabling retains the manifest -- the same rule `crates/cadred/src/plugins.rs` keeps.
    expect(machinePlugin("m-1", "cadre.asset-studio")?.manifest.id).toBe("cadre.asset-studio");
  });

  it("keeps two machines' rosters apart", () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    setMachinePlugins("m-2", [assetStudio(false)]);
    expect(isPluginContributionEnabled("m-1", "cadre.asset-studio", "cadre.asset-studio.editor")).toBe(true);
    expect(isPluginContributionEnabled("m-2", "cadre.asset-studio", "cadre.asset-studio.editor")).toBe(false);
  });

  it("returns a disconnected machine to unknown and notifies its live panes", () => {
    const seen: string[] = [];
    onMachinePluginsChanged((machineId) => seen.push(machineId));
    setMachinePlugins("m-1", [assetStudio(true)]);

    clearMachinePlugins("m-1");

    expect(pluginContributionStatus("m-1", "cadre.asset-studio", "cadre.asset-studio.editor")).toBe("unknown");
    expect(seen).toEqual(["m-1", "m-1"]);
    // Clearing an already-unknown machine is not a second edge.
    clearMachinePlugins("m-1");
    expect(seen).toEqual(["m-1", "m-1"]);
  });

  it("clears every cached machine while leaving listeners subscribed", () => {
    const seen: string[] = [];
    onMachinePluginsChanged((machineId) => seen.push(machineId));
    setMachinePlugins("m-1", [assetStudio(true)]);
    setMachinePlugins("m-2", [assetStudio(false)]);

    clearAllMachinePlugins();

    expect(hasMachinePlugins("m-1")).toBe(false);
    expect(hasMachinePlugins("m-2")).toBe(false);
    expect(seen).toEqual(["m-1", "m-2", "m-1", "m-2"]);
  });

  it("notifies a listener on every roster write for that machine, including the first", () => {
    const seen: string[] = [];
    const unsubscribe = onMachinePluginsChanged((machineId) => seen.push(machineId));

    // The first write is the edge a disabled-only listener could never report, and the one a
    // pending pane is waiting for: `unknown` -> a real answer.
    setMachinePlugins("m-1", [assetStudio(true)]);
    expect(seen).toEqual(["m-1"]);

    setMachinePlugins("m-1", [assetStudio(false)]);
    setMachinePlugins("m-2", [assetStudio(true)]);
    expect(seen).toEqual(["m-1", "m-1", "m-2"]);

    unsubscribe();
    setMachinePlugins("m-1", [assetStudio(true)]);
    expect(seen).toEqual(["m-1", "m-1", "m-2"]);
  });

  it("reads the new roster from inside the notification, not the one it replaced", () => {
    const seen: string[] = [];
    onMachinePluginsChanged((machineId) =>
      seen.push(pluginContributionStatus(machineId, "cadre.asset-studio", "cadre.asset-studio.editor")));
    setMachinePlugins("m-1", [assetStudio(true)]);
    setMachinePlugins("m-1", [assetStudio(false)]);
    expect(seen).toEqual(["enabled", "disabled"]);
  });

  it("survives a listener that unsubscribes itself while being notified", () => {
    let calls = 0;
    const unsubscribe = onMachinePluginsChanged(() => {
      calls += 1;
      unsubscribe();
    });
    onMachinePluginsChanged(() => { calls += 1; });
    setMachinePlugins("m-1", [assetStudio(true)]);
    expect(calls).toBe(2);
    setMachinePlugins("m-1", [assetStudio(false)]);
    expect(calls).toBe(3); // Only the second listener is left.
  });

  it("holds no listener after every subscriber has unsubscribed", () => {
    expect(pluginRegistryListenerCount()).toBe(0);
    const first = onMachinePluginsChanged(() => {});
    const second = onMachinePluginsChanged(() => {});
    expect(pluginRegistryListenerCount()).toBe(2);
    first();
    second();
    expect(pluginRegistryListenerCount()).toBe(0);
    // Idempotent: a double unsubscribe must not take somebody else's slot with it.
    first();
    const third = onMachinePluginsChanged(() => {});
    expect(pluginRegistryListenerCount()).toBe(1);
    third();
    expect(pluginRegistryListenerCount()).toBe(0);
  });
});
