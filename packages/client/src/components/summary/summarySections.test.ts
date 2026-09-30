/**
 * The Summary card's section registry, and the offer rules a plugin section goes through.
 *
 * The point of these cases is that a section is offered by the **manifest**, through the same two
 * enablement layers every other contribution answers to -- not by a check this module invents. So
 * the fixture is a real `PluginManifestMsg` and the assertions are about which of its contributions
 * come back.
 */

import { describe, expect, it } from "vitest";
import type { MachinePluginStateMsg, PluginManifestMsg } from "@cadre/protocol";
import { PLUGIN_SECTION_ORDER, SUMMARY_SECTION_ORDER, pluginSummarySections, withPluginSections, type SummarySection } from "./summarySections.js";

/** A manifest with one contribution of each kind a section test cares about. */
function manifest(contributions: unknown[]): PluginManifestMsg {
  return {
    id: "acme.notes",
    name: "Notes",
    version: "1.0.0",
    engines: { cadre: "*" },
    permissions: [],
    contributions,
  } as unknown as PluginManifestMsg;
}

function section(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: "panelSection",
    panel: "summary",
    id: "acme.notes.card",
    title: "Notes",
    entry: "frame/notes.html",
    scope: { min: "app", max: "session" },
    ...overrides,
  };
}

function plugin(contributions: unknown[], enabled = true, installedAt = "2026-09-01T00:00:00Z"): MachinePluginStateMsg {
  return {
    manifest: manifest(contributions),
    enabled,
    installed: { version: "1.0.0", source: "bundled", installedAt, platform: "any" },
  } as MachinePluginStateMsg;
}

const INSTALLED = ["acme.notes"];

/** One plugin under its own id, with one section contribution. */
function pluginFor(pluginId: string, contributionId: string, installedAt: string): MachinePluginStateMsg {
  return {
    manifest: { ...(manifest([section({ id: contributionId })]) as unknown as Record<string, unknown>), id: pluginId },
    enabled: true,
    installed: { version: "1.0.0", source: "bundled", installedAt, platform: "any" },
  } as unknown as MachinePluginStateMsg;
}

describe("plugin Summary sections", () => {
  it("offers a panelSection that names this panel", () => {
    const sections = pluginSummarySections([plugin([section()])], "summary", "session", INSTALLED);
    expect(sections).toHaveLength(1);
    expect(sections[0]).toMatchObject({
      kind: "plugin",
      pluginId: "acme.notes",
      contributionId: "acme.notes.card",
      title: "Notes",
    });
  });

  it("leaves out a contribution that names a different panel", () => {
    // `panel` is a closed enum, so a *known* panel that is not this one is simply not this list's
    // business -- and this is the guard that would otherwise put another panel's section here.
    expect(pluginSummarySections([plugin([section({ panel: "timeline" })])], "summary", "session", INSTALLED)).toEqual([]);
  });

  it("leaves out every other kind", () => {
    const other = [
      { kind: "editor", id: "acme.notes.e", title: "E", entry: "frame/e.html", scope: { min: "app", max: "app" } },
      { kind: "widget", id: "acme.notes.w", title: "W", entry: "frame/w.html", scope: { min: "app", max: "app" } },
      { kind: "service", id: "acme.notes.s", name: "S", scope: { min: "app", max: "app" }, entry: "service/s.mjs", methods: [] },
    ];
    expect(pluginSummarySections([plugin(other)], "summary", "session", INSTALLED)).toEqual([]);
  });

  it("requires the plugin to be installed app-wide", () => {
    // The person's recorded answer, which no machine can overrule.
    expect(pluginSummarySections([plugin([section()])], "summary", "session", [])).toEqual([]);
    expect(pluginSummarySections([plugin([section()])], "summary", "session", undefined)).toEqual([]);
  });

  it("requires the machine to have it enabled, unless the section is app-level", () => {
    expect(pluginSummarySections([plugin([section()], false)], "summary", "session", INSTALLED)).toEqual([]);
    // `app..app` is admitted without a machine's say -- the same carve-out `contributionOffered` makes.
    const appLevel = section({ scope: { min: "app", max: "app" } });
    expect(pluginSummarySections([plugin([appLevel], false)], "summary", "app", INSTALLED)).toHaveLength(1);
  });

  it("refuses a section deeper than the panel it would be drawn in", () => {
    // The rule is one-directional, and it is easy to state backwards: a deeper entry point may offer
    // a shallower contribution, but not the reverse. A session-minimum section needs a chat to
    // function, so a *project*-level entry point may not offer it -- and a session-level panel may
    // offer a project-minimum one, which the case below pins so the direction cannot drift.
    const needsChat = section({ scope: { min: "session", max: "session" } });
    expect(pluginSummarySections([plugin([needsChat])], "summary", "project", INSTALLED)).toEqual([]);
    const needsCheckout = section({ scope: { min: "project", max: "session" } });
    expect(pluginSummarySections([plugin([needsCheckout])], "summary", "session", INSTALLED)).toHaveLength(1);
  });

  it("has no roster to read before one has arrived", () => {
    expect(pluginSummarySections(undefined, "summary", "session", INSTALLED)).toEqual([]);
  });

  it("orders contributed sections by install time, not by the order the roster reports them", () => {
    // The owner's decided rule (2026-10-01, answer 5): the host fixes where a plugin's section
    // goes. A bundled package's `installedAt` is the fixed timestamp the loader stamps it with, so
    // this is stable across boots; a person-installed package lands after the bundled ones.
    // `zebra` installed first and naming the later id, so a sort by id would put them the other way.
    const older = pluginFor("acme.zebra", "acme.zebra.card", "2026-01-01T00:00:00Z");
    const newer = pluginFor("acme.alpha", "acme.alpha.card", "2026-06-01T00:00:00Z");
    const both = ["acme.zebra", "acme.alpha"];
    const forward = pluginSummarySections([older, newer], "summary", "session", both).map((s) => s.id);
    const reversed = pluginSummarySections([newer, older], "summary", "session", both).map((s) => s.id);
    expect(forward).toEqual(reversed);
    // Install order, so the older package is first even though its id sorts later.
    expect(forward).toEqual(["acme.zebra:acme.zebra.card", "acme.alpha:acme.alpha.card"]);
  });

  it("breaks a tie on install time by id, so one order serves every read", () => {
    const at = "2026-06-01T00:00:00Z";
    const a = pluginFor("acme.alpha", "acme.alpha.card", at);
    const z = pluginFor("acme.zebra", "acme.zebra.card", at);
    const both = ["acme.alpha", "acme.zebra"];
    expect(pluginSummarySections([a, z], "summary", "session", both).map((s) => s.id))
      .toEqual(pluginSummarySections([z, a], "summary", "session", both).map((s) => s.id));
  });

  it("carries the size hint a manifest declares, and none when it declares none", () => {
    const [compact] = pluginSummarySections([plugin([section({ sizeHint: "compact" })])], "summary", "session", INSTALLED);
    expect(compact).toMatchObject({ sizeHint: "compact" });
    const [defaulted] = pluginSummarySections([plugin([section()])], "summary", "session", INSTALLED);
    expect(defaulted).not.toHaveProperty("sizeHint");
  });
});

describe("the section list", () => {
  const builtin = (id: string, order: number): SummarySection => ({ kind: "builtin", id, order, node: null });

  it("draws every built-in before every contributed section", () => {
    const contributed = pluginSummarySections([plugin([section()])], "summary", "session", INSTALLED);
    const order = withPluginSections([builtin("sources", SUMMARY_SECTION_ORDER.sources)], contributed);
    expect(order.map((s) => s.id)).toEqual(["sources", "acme.notes:acme.notes.card"]);
    // The contributed section is behind every built-in number, not merely behind this one.
    for (const section of contributed) {
      expect(section.order).toBeGreaterThan(SUMMARY_SECTION_ORDER.sources);
      expect(section.order).toBe(PLUGIN_SECTION_ORDER);
    }
  });

  it("sorts the built-ins by their order number, so the gaps are usable", () => {
    const order = withPluginSections([builtin("outputs", SUMMARY_SECTION_ORDER.outputs), builtin("plan", SUMMARY_SECTION_ORDER.plan)], []);
    expect(order.map((s) => s.id)).toEqual(["plan", "outputs"]);
  });
});
