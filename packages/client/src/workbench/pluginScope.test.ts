import { describe, expect, it } from "vitest";
import type { MachinePluginStateMsg } from "@kax/protocol";
import { contributionOffered, contributionScope, isPluginInstalled } from "./pluginScope.js";
import { BUNDLED_PLUGINS_PRESENT } from "../test-support/bundledPlugins.js";

const studio: MachinePluginStateMsg = {
  enabled: true,
  manifest: {
    id: "kax.asset-studio", name: "2D Asset Studio", version: "1.0.0", engines: { kax: "*" }, permissions: [], contributions: [
      { kind: "editor", id: "kax.asset-studio.editor", title: "2D Asset Studio", entry: "x.html", scope: { min: "project", max: "session" } },
    ],
  },
};
/** A roster from a daemon whose manifests predate `scope`. */
const legacy: MachinePluginStateMsg = {
  enabled: true,
  manifest: { ...studio.manifest, contributions: [{ kind: "editor", id: "kax.asset-studio.editor", title: "2D Asset Studio", entry: "x.html" } as never] },
};
const unknownLegacy: MachinePluginStateMsg = {
  enabled: true,
  manifest: { id: "someone-else", name: "?", version: "1.0.0", engines: { kax: "*" }, permissions: [], contributions: [{ kind: "editor", id: "e", title: "E", entry: "e.html" } as never] },
};

describe("contributionScope", () => {
  it("reads the declared scope", () => {
    expect(contributionScope(studio.manifest, "kax.asset-studio.editor")).toEqual({ min: "project", max: "session" });
  });

  it.skipIf(!BUNDLED_PLUGINS_PRESENT)("completes an unscoped roster entry from the bundled manifest of the same plugin", () => {
    expect(contributionScope(legacy.manifest, "kax.asset-studio.editor")).toEqual({ min: "project", max: "session" });
  });

  it.skipIf(!BUNDLED_PLUGINS_PRESENT)("offers Sync for a project even when its daemon predates contribution scopes", () => {
    const sync: MachinePluginStateMsg = {
      enabled: true,
      manifest: { id: "kax.gear-zero-sync", name: "Gear Zero Sync", version: "0.1.0", engines: { kax: "*" }, permissions: [], contributions: [
        { kind: "editor", id: "kax.gear-zero-sync.editor", title: "Gear Zero Sync", entry: "kax.gear-zero-sync.html" } as never,
      ] },
    };
    expect(contributionScope(sync.manifest, "kax.gear-zero-sync.editor")).toEqual({ min: "project", max: "project" });
    expect(contributionOffered(sync, "kax.gear-zero-sync.editor", "project", ["kax.gear-zero-sync"])).toBe(true);
    expect(contributionOffered(sync, "kax.gear-zero-sync.editor", "machine", ["kax.gear-zero-sync"])).toBe(false);
  });

  it("treats an unscoped, unbundled contribution as session-only -- the one level an old daemon served", () => {
    expect(contributionScope(unknownLegacy.manifest, "e")).toEqual({ min: "session", max: "session" });
  });

  it("has no scope for a theme or an unknown id", () => {
    expect(contributionScope(studio.manifest, "nope")).toBeUndefined();
  });
});

const pet: MachinePluginStateMsg = {
  enabled: false,
  manifest: { id: "kax.desktop-pet", name: "Desktop Pet", version: "1.0.0", engines: { kax: "*" }, permissions: [], contributions: [
    { kind: "widget", id: "kax.desktop-pet.widget", title: "Desktop Pet", entry: "kax.desktop-pet.html", scope: { min: "app", max: "app" } },
  ] },
};
const ALL = ["kax.asset-studio", "kax.desktop-pet"];

describe("contributionOffered", () => {
  it("withdraws contributions whose enabled plugin is blocked by a disabled dependency", () => {
    expect(contributionOffered({ ...studio, blocked: ["Git is disabled"] }, "kax.asset-studio.editor", "session", ALL)).toBe(false);
  });
  it("offers a contribution to any level at or above its min", () => {
    expect(contributionOffered(studio, "kax.asset-studio.editor", "session", ALL)).toBe(true);
    expect(contributionOffered(studio, "kax.asset-studio.editor", "project", ALL)).toBe(true);
    expect(contributionOffered(studio, "kax.asset-studio.editor", "machine", ALL)).toBe(false);
    expect(contributionOffered(studio, "kax.asset-studio.editor", "app", ALL)).toBe(false);
  });

  it("offers nothing from a plugin that is off on the machine, or not installed app-wide", () => {
    expect(contributionOffered({ ...studio, enabled: false }, "kax.asset-studio.editor", "session", ALL)).toBe(false);
    expect(contributionOffered(studio, "kax.asset-studio.editor", "session", ["kax.desktop-pet"])).toBe(false);
    // Never recorded is not "everything": it offers nothing until the first roster seeds it.
    expect(contributionOffered(studio, "kax.asset-studio.editor", "session", undefined)).toBe(false);
  });

  it("an app-level contribution answers to the installed set alone; no machine has a say", () => {
    expect(contributionOffered(pet, "kax.desktop-pet.widget", "app", ALL)).toBe(true);
    expect(contributionOffered({ manifest: pet.manifest }, "kax.desktop-pet.widget", "app", ALL)).toBe(true);
    expect(contributionOffered(pet, "kax.desktop-pet.widget", "app", ["kax.asset-studio"])).toBe(false);
  });
});

describe("isPluginInstalled", () => {
  it("is false for an unrecorded set", () => {
    expect(isPluginInstalled(undefined, "kax.asset-studio")).toBe(false);
    expect(isPluginInstalled([], "kax.asset-studio")).toBe(false);
    expect(isPluginInstalled(["kax.asset-studio"], "kax.asset-studio")).toBe(true);
  });
});
