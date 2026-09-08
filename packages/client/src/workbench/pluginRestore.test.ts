import { describe, expect, it } from "vitest";
import { pluginTabState, type PluginTabFacts } from "./pluginRestore.js";

const live: PluginTabFacts = { level: "project", bundled: true, installed: true, roster: "enabled", machine: "online", session: "none" };

describe("pluginTabState", () => {
  it("is live when every anchor is in place", () => {
    expect(pluginTabState(live)).toEqual({ kind: "live" });
    expect(pluginTabState({ ...live, level: "session", session: "present" })).toEqual({ kind: "live" });
  });

  it("is gone for good when this build ships no frame, whatever else is true", () => {
    expect(pluginTabState({ ...live, bundled: false, machine: "unknown" })).toEqual({ kind: "gone", reason: "no-bundle" });
  });

  it("is gone when uninstalled app-wide, before any machine is consulted", () => {
    expect(pluginTabState({ ...live, installed: false, machine: "unknown" })).toEqual({ kind: "gone", reason: "not-installed" });
  });

  it("an app tab needs no machine and no roster, only to be installed", () => {
    expect(pluginTabState({ level: "app", bundled: true, installed: true, roster: "unknown", machine: "none", session: "none" })).toEqual({ kind: "live" });
    expect(pluginTabState({ level: "app", bundled: true, installed: false, roster: "enabled", machine: "none", session: "none" })).toEqual({ kind: "gone", reason: "not-installed" });
  });

  it("waits for its machine, naming what it waits for", () => {
    expect(pluginTabState({ ...live, machine: "unknown" })).toEqual({ kind: "waiting", reason: "machine-unknown" });
    expect(pluginTabState({ ...live, machine: "offline" })).toEqual({ kind: "waiting", reason: "machine-offline" });
    expect(pluginTabState({ ...live, roster: "unknown" })).toEqual({ kind: "waiting", reason: "roster-pending" });
  });

  it("is gone when the roster says the plugin is off, once the machine has answered", () => {
    expect(pluginTabState({ ...live, roster: "disabled" })).toEqual({ kind: "gone", reason: "disabled" });
    // Offline first: an offline machine has not said no, it has said nothing.
    expect(pluginTabState({ ...live, roster: "disabled", machine: "offline" })).toEqual({ kind: "waiting", reason: "machine-offline" });
  });

  it("a session tab is gone when its chat ended, and waits when the chat is not (yet) listed", () => {
    expect(pluginTabState({ ...live, level: "session", session: "ended" })).toEqual({ kind: "gone", reason: "session-ended" });
    expect(pluginTabState({ ...live, level: "session", session: "unknown" })).toEqual({ kind: "waiting", reason: "session-unknown" });
  });

  it("a project tab never reaches session-ended, whatever the session facts say", () => {
    expect(pluginTabState({ ...live, level: "project", session: "ended" })).toEqual({ kind: "live" });
    expect(pluginTabState({ ...live, level: "machine", session: "unknown" })).toEqual({ kind: "live" });
  });
});
