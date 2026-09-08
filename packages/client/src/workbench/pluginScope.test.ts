import { describe, expect, it } from "vitest";
import type { MachinePluginStateMsg } from "@cadre/protocol";
import { contributionOffered, contributionScope, isPluginInstalled } from "./pluginScope.js";

const studio: MachinePluginStateMsg = {
  enabled: true,
  manifest: {
    id: "asset-studio", name: "2D Asset Studio", version: "1.0.0", engines: { cadre: "*" }, permissions: [], contributions: [
      { kind: "editor", id: "asset-studio.editor", title: "2D Asset Studio", entry: "x.html", scope: { min: "project", max: "session" } },
    ],
  },
};
/** A roster from a daemon whose manifests predate `scope`. */
const legacy: MachinePluginStateMsg = {
  enabled: true,
  manifest: { ...studio.manifest, contributions: [{ kind: "editor", id: "asset-studio.editor", title: "2D Asset Studio", entry: "x.html" } as never] },
};
const unknownLegacy: MachinePluginStateMsg = {
  enabled: true,
  manifest: { id: "someone-else", name: "?", version: "1.0.0", engines: { cadre: "*" }, permissions: [], contributions: [{ kind: "editor", id: "e", title: "E", entry: "e.html" } as never] },
};

describe("contributionScope", () => {
  it("reads the declared scope", () => {
    expect(contributionScope(studio.manifest, "asset-studio.editor")).toEqual({ min: "project", max: "session" });
  });

  it("completes an unscoped roster entry from the bundled manifest of the same plugin", () => {
    expect(contributionScope(legacy.manifest, "asset-studio.editor")).toEqual({ min: "project", max: "session" });
  });

  it("offers Sync for a project even when its daemon predates contribution scopes", () => {
    const sync: MachinePluginStateMsg = {
      enabled: true,
      manifest: { id: "gear-zero-sync", name: "Gear Zero Sync", version: "0.1.0", engines: { cadre: "*" }, permissions: [], contributions: [
        { kind: "editor", id: "gear-zero-sync.editor", title: "Gear Zero Sync", entry: "gear-zero-sync.html" } as never,
      ] },
    };
    expect(contributionScope(sync.manifest, "gear-zero-sync.editor")).toEqual({ min: "project", max: "project" });
    expect(contributionOffered(sync, "gear-zero-sync.editor", "project", ["gear-zero-sync"])).toBe(true);
    expect(contributionOffered(sync, "gear-zero-sync.editor", "machine", ["gear-zero-sync"])).toBe(false);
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
  manifest: { id: "desktop-pet", name: "Desktop Pet", version: "1.0.0", engines: { cadre: "*" }, permissions: [], contributions: [
    { kind: "widget", id: "desktop-pet.widget", title: "Desktop Pet", entry: "desktop-pet.html", scope: { min: "app", max: "app" } },
  ] },
};
const ALL = ["asset-studio", "desktop-pet"];

describe("contributionOffered", () => {
  it("offers a contribution to any level at or above its min", () => {
    expect(contributionOffered(studio, "asset-studio.editor", "session", ALL)).toBe(true);
    expect(contributionOffered(studio, "asset-studio.editor", "project", ALL)).toBe(true);
    expect(contributionOffered(studio, "asset-studio.editor", "machine", ALL)).toBe(false);
    expect(contributionOffered(studio, "asset-studio.editor", "app", ALL)).toBe(false);
  });

  it("offers nothing from a plugin that is off on the machine, or not installed app-wide", () => {
    expect(contributionOffered({ ...studio, enabled: false }, "asset-studio.editor", "session", ALL)).toBe(false);
    expect(contributionOffered(studio, "asset-studio.editor", "session", ["desktop-pet"])).toBe(false);
    // Never recorded is not "everything": it offers nothing until the first roster seeds it.
    expect(contributionOffered(studio, "asset-studio.editor", "session", undefined)).toBe(false);
  });

  it("an app-level contribution answers to the installed set alone; no machine has a say", () => {
    expect(contributionOffered(pet, "desktop-pet.widget", "app", ALL)).toBe(true);
    expect(contributionOffered({ manifest: pet.manifest }, "desktop-pet.widget", "app", ALL)).toBe(true);
    expect(contributionOffered(pet, "desktop-pet.widget", "app", ["asset-studio"])).toBe(false);
  });
});

describe("isPluginInstalled", () => {
  it("is false for an unrecorded set", () => {
    expect(isPluginInstalled(undefined, "asset-studio")).toBe(false);
    expect(isPluginInstalled([], "asset-studio")).toBe(false);
    expect(isPluginInstalled(["asset-studio"], "asset-studio")).toBe(true);
  });
});
