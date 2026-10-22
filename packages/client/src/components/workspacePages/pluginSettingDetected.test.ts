import { describe, expect, it } from "vitest";
import type { PluginSettingFieldMsg } from "@cadre/protocol";
import { prefillDetected } from "./pluginSettingDetected.js";

const godot: PluginSettingFieldMsg = { key: "godotPath", kind: "text", label: "Godot executable" };
const timeout: PluginSettingFieldMsg = { key: "renderTimeoutMs", kind: "text", label: "Render timeout" };
const winget = "C:\\Users\\wang\\AppData\\Local\\Microsoft\\WinGet\\Packages\\GodotEngine.GodotEngine_8wekyb3d8bbwe\\Godot_v4.7-stable_win64.exe";
const scoop = "C:\\Users\\wang\\scoop\\apps\\godot\\current\\godot.exe";

describe("prefillDetected (#1384)", () => {
  it("fills an empty box with the one Godot found", () => {
    const { values, filled } = prefillDetected([godot, timeout], { renderTimeoutMs: "30000" }, { godotPath: [winget] });
    expect(values).toEqual({ godotPath: winget, renderTimeoutMs: "30000" });
    expect([...filled]).toEqual(["godotPath"]);
  });

  it("leaves the choice to the person when several are found", () => {
    const { values, filled } = prefillDetected([godot], {}, { godotPath: [winget, scoop] });
    expect(values).toEqual({});
    expect(filled.size).toBe(0);
  });

  it("never replaces a path that is already set, and fills nothing without a detection", () => {
    expect(prefillDetected([godot], { godotPath: "D:\\Godot\\Godot.exe" }, { godotPath: [winget] }).values).toEqual({ godotPath: "D:\\Godot\\Godot.exe" });
    expect(prefillDetected([godot], { godotPath: "  " }, { godotPath: [winget] }).values.godotPath).toBe(winget);
    expect(prefillDetected([godot], {}, undefined).filled.size).toBe(0);
    expect(prefillDetected([{ ...godot, kind: "secret" }], {}, { godotPath: [winget] }).filled.size).toBe(0);
  });
});
