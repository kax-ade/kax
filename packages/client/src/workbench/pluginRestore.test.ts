import { describe, expect, it } from "vitest";
import { pluginTabState, type PluginTabFacts } from "./pluginRestore.js";

const live: PluginTabFacts = { level: "project", hasDocument: true, installed: true, roster: "enabled", machine: "online", session: "none" };

describe("pluginTabState", () => {
  it("is live when every anchor is in place", () => {
    expect(pluginTabState(live)).toEqual({ kind: "live" });
    expect(pluginTabState({ ...live, level: "session", session: "present" })).toEqual({ kind: "live" });
  });

  it("is gone when uninstalled app-wide, before any machine or roster is consulted", () => {
    // The person's own answer, recorded, and no machine can overrule it -- not even by not being
    // here, which is why this outranks every rule that would otherwise make the tab wait.
    expect(pluginTabState({ ...live, installed: false })).toEqual({ kind: "gone", reason: "not-installed" });
    expect(pluginTabState({ ...live, installed: false, machine: "unknown" })).toEqual({ kind: "gone", reason: "not-installed" });
    expect(pluginTabState({ ...live, installed: false, roster: "unknown" })).toEqual({ kind: "gone", reason: "not-installed" });
    expect(pluginTabState({ ...live, installed: false, level: "app" })).toEqual({ kind: "gone", reason: "not-installed" });
  });

  it("is gone for good when the roster names no document for the contribution, once the roster has answered", () => {
    expect(pluginTabState({ ...live, hasDocument: false })).toEqual({ kind: "gone", reason: "no-document" });
    expect(pluginTabState({ ...live, hasDocument: false, level: "session", session: "present" })).toEqual({ kind: "gone", reason: "no-document" });
    expect(pluginTabState({ ...live, hasDocument: false, level: "app" })).toEqual({ kind: "gone", reason: "no-document" });
  });

  it("does not read the document fact before the roster is here: an unread roster has no entry to name", () => {
    // For a machine-level tab or deeper the document comes from the roster, so `hasDocument: false`
    // beside an unknown roster is the roster's absence, not a verdict -- the tab waits for the
    // roster, and for the machine before it.
    expect(pluginTabState({ ...live, hasDocument: false, roster: "unknown" })).toEqual({ kind: "waiting", reason: "roster-pending" });
    expect(pluginTabState({ ...live, hasDocument: false, machine: "unknown" })).toEqual({ kind: "waiting", reason: "machine-unknown" });
    expect(pluginTabState({ ...live, hasDocument: false, machine: "offline" })).toEqual({ kind: "waiting", reason: "machine-offline" });
    // A roster that says no says so, whatever the (meaningless) document fact reads.
    expect(pluginTabState({ ...live, hasDocument: false, roster: "disabled" })).toEqual({ kind: "gone", reason: "disabled" });
  });

  it("an app tab needs no machine and no roster, only to be installed and to have a document", () => {
    // An `app` tab's document is answerable from this build's own copy of the manifest
    // (`pluginPane.manifestEntry`), so an unread roster and an offline machine say nothing here.
    expect(pluginTabState({ level: "app", hasDocument: true, installed: true, roster: "unknown", machine: "none", session: "none" })).toEqual({ kind: "live" });
    expect(pluginTabState({ level: "app", hasDocument: true, installed: true, roster: "disabled", machine: "offline", session: "none" })).toEqual({ kind: "live" });
    expect(pluginTabState({ level: "app", hasDocument: true, installed: false, roster: "enabled", machine: "none", session: "none" })).toEqual({ kind: "gone", reason: "not-installed" });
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
