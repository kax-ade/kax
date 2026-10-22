import { describe, expect, it } from "vitest";
import type { MachinePluginStateMsg, NodeRuntimeResolutionMsg } from "@cadre/protocol";
import { runEnvironmentChecks, type EnvironmentCheckInput } from "./environmentChecks.js";
import { godotCheckInput, godotPlugins } from "./godotCheckInput.js";

const located = { path: "/usr/bin/node", version: "22.12.0", source: "system" as const };
const node: NodeRuntimeResolutionMsg = {
  node: located, configured: null, system: located, systemError: null, managed: null,
  managedVersion: "22.12.0", minimumMajor: 22,
};
const winget = "C:\\Users\\wang\\AppData\\Local\\Microsoft\\WinGet\\Packages\\GodotEngine.GodotEngine_8wekyb3d8bbwe\\Godot_v4.7-stable_win64.exe";
const steam = "D:\\SteamLibrary\\steamapps\\common\\Godot Engine\\godot.windows.editor.x86_64.exe";

function findings(godot: EnvironmentCheckInput["godot"]) {
  return runEnvironmentChecks({
    machine: { capabilities: ["claude"] },
    providers: [{
      vendor: "claude", mode: "cli", profiles: [],
      executable: { path: "/usr/local/bin/claude", version: "9.9.9", state: "ok", method: "auto" },
      reference: { entries: [{ key: "account.email", value: "dev@test" }] },
    } as never],
    node,
    ...(godot === undefined ? {} : { godot }),
  }).filter((finding) => finding.id.startsWith("godot:"));
}

function plugin(id: string, name: string, enabled: boolean, settings: { key: string; kind: "text" | "secret" }[]): MachinePluginStateMsg {
  return {
    enabled,
    manifest: { id, name, version: "1.0.0", permissions: [], contributions: [], settings: settings.map((s) => ({ ...s, label: s.key })) },
  } as unknown as MachinePluginStateMsg;
}

describe("the Godot check (#1384)", () => {
  it("is silent until a Godot plugin is enabled, and when one has a path set", () => {
    expect(findings(undefined)).toEqual([]);
    expect(findings({ plugins: [], configured: false, detected: [] })).toEqual([]);
    expect(findings({ plugins: ["UI Studio"], configured: true, detected: [] })).toEqual([]);
  });

  it("says nothing when exactly one Godot is found, because that one is used", () => {
    expect(findings({ plugins: ["UI Studio"], configured: false, detected: [winget] })).toEqual([]);
  });

  it("warns when no Godot is found, naming the plugins that need it", () => {
    expect(findings({ plugins: ["UI Studio", "Godot Play"], configured: false, detected: [] })).toEqual([{
      id: "godot:missing", severity: "warning", message: "godotMissing",
      params: { plugins: "UI Studio, Godot Play" }, fix: { kind: "openPluginStore" },
    }]);
  });

  it("notes several installs and names the one in use", () => {
    const [finding] = findings({ plugins: ["UI Studio"], configured: false, detected: [winget, steam] });
    expect(finding).toMatchObject({
      id: "godot:several", severity: "info", message: "godotSeveral",
      params: { count: "2", path: winget }, fix: { kind: "openPluginStore" },
    });
    expect(finding?.detail).toBe(`${winget}\n${steam}`);
  });
});

describe("godotCheckInput", () => {
  const ui = plugin("cadre.ui-studio", "UI Studio", true, [{ key: "godotPath", kind: "text" }]);
  const play = plugin("cadre.godot-play", "Godot Play", true, [{ key: "godotPath", kind: "text" }]);
  const off = plugin("cadre.gear-zero-sync", "Zero Sync", false, [{ key: "godotPath", kind: "text" }]);
  const other = plugin("cadre.asset-studio", "Asset Studio", true, [{ key: "apiKey", kind: "secret" }]);

  it("counts only enabled plugins declaring a godotPath text setting", () => {
    expect(godotPlugins([ui, off, other, play]).map((p) => p.manifest.id)).toEqual(["cadre.ui-studio", "cadre.godot-play"]);
  });

  it("names only the plugins with no path set, and takes the daemon's detection", () => {
    const input = godotCheckInput([ui, play], [
      { values: {}, secretsSet: [], detected: { godotPath: [winget, steam] } },
      { values: { godotPath: "  " }, secretsSet: [] },
    ]);
    expect(input).toEqual({ plugins: ["UI Studio", "Godot Play"], configured: false, detected: [winget, steam] });
    expect(godotCheckInput([ui], [{ values: { godotPath: winget }, secretsSet: [] }]).configured).toBe(true);
    // A path set for one plugin does not vouch for another left to the search.
    expect(godotCheckInput([ui, play], [
      { values: { godotPath: "E:\\Godot\\Godot.exe" }, secretsSet: [] },
      { values: {}, secretsSet: [] },
    ])).toEqual({ plugins: ["Godot Play"], configured: false, detected: [] });
    expect(godotCheckInput([ui], [{ values: {}, secretsSet: [] }]).detected).toEqual([]);
  });
});
