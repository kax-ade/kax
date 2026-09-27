/**
 * What a plugin tab is allowed to do right now, from what the host knows about its anchors.
 *
 * A restored tab (and an open one whose machine drops, or whose plugin is turned off) is one of
 * three things: **live**, with a frame; **waiting**, for an anchor that may still arrive -- the tab
 * stays, says what it waits for, and goes live the moment it can; or **gone**, a terminal state that
 * is still visible and offers a way out. Nothing here closes a tab: a tab the reader did not close
 * is not dropped by the host, whatever happened to its anchors (spec §6, D3).
 *
 * Pure, so the rules are testable one by one and the controller that applies them only gathers facts.
 */

import type { PluginScopeLevelMsg } from "@cadre/protocol";
import type { PluginContributionStatus } from "./pluginRegistry.js";

export type PluginTabWaiting = "machine-unknown" | "machine-offline" | "roster-pending" | "session-unknown" | "document-pending";
/**
 * Four terminal reasons, and each blames a different party, which is the whole point of keeping them
 * apart: a reader should not be told the wrong one.
 *
 * `not-installed`: the plugin is not in the app-wide installed set (the *person's* answer, recorded;
 * spec §3, D5). `disabled`: it is installed but turned off on the machine that gates this tab (the
 * machine's answer). `no-document`: the roster names no frame document for the contribution -- a
 * service, a theme (the *package's* fact; it supersedes the old `no-bundle`, which said the same
 * thing back when frame documents were a table in this build rather than files in a package).
 * `no-loader`: this build ships no loader frame to show any document in (the *app's* fact; only the
 * controller produces it, from `pluginFrameLoader.ts`'s `blocked`).
 */
export type PluginTabGone = "disabled" | "not-installed" | "no-document" | "no-loader" | "session-ended";
export type PluginTabState =
  | { kind: "live" }
  | { kind: "waiting"; reason: PluginTabWaiting }
  | { kind: "gone"; reason: PluginTabGone };

export interface PluginTabFacts {
  level: PluginScopeLevelMsg;
  /**
   * A frame document exists for this contribution -- an editor or widget `entry`, in the package the
   * gating machine holds, else in this build's own copy of the manifest (`pluginFrames.ts`'s
   * `pluginFrameEntry`). For a `machine`-level tab or deeper it is read only once `roster` has
   * answered, so an unread roster is `waiting`, never `gone`.
   */
  hasDocument: boolean;
  /** The plugin is in the app-wide installed set (spec §3, D5). */
  installed: boolean;
  /** The gating machine's roster, as `pluginRegistry` mirrors it. */
  roster: PluginContributionStatus;
  /** `none` for a tab with no machine anchor; `unknown` for a machine the active connection does not list. */
  machine: "none" | "unknown" | "offline" | "online";
  /**
   * `none` for a tab with no session anchor; `unknown` for a session the store does not hold --
   * which at startup is indistinguishable from "not listed yet", so it waits rather than dies.
   */
  session: "none" | "unknown" | "present" | "ended";
}

/** First matching rule wins; the order is the argument for each verdict. */
export function pluginTabState(facts: PluginTabFacts): PluginTabState {
  // Uninstalled app-wide is a recorded answer that no machine can overrule, so it outranks every
  // rule below -- including the ones that would only make the tab wait. Terminal until the Store
  // changes it.
  if (!facts.installed) return { kind: "gone", reason: "not-installed" };
  // An app tab is bound to no machine that could be missing, and no machine's roster has a say in
  // it: installed is the whole of its enablement. All that is left to ask is whether there is a
  // document to show -- a service or a theme has none, and that is terminal.
  if (facts.level === "app") return facts.hasDocument ? { kind: "live" } : { kind: "gone", reason: "no-document" };
  // A machine that is not here has not said no; it has said nothing. Offline outranks a roster that
  // was read while it was up, and a roster still on the wire outranks anything the roster could say.
  if (facts.machine === "unknown" || facts.machine === "none") return { kind: "waiting", reason: "machine-unknown" };
  if (facts.machine === "offline") return { kind: "waiting", reason: "machine-offline" };
  if (facts.roster === "unknown") return { kind: "waiting", reason: "roster-pending" };
  if (facts.roster === "disabled") return { kind: "gone", reason: "disabled" };
  if (!facts.hasDocument) return { kind: "gone", reason: "no-document" };
  if (facts.level === "session") {
    if (facts.session === "ended") return { kind: "gone", reason: "session-ended" };
    if (facts.session !== "present") return { kind: "waiting", reason: "session-unknown" };
  }
  return { kind: "live" };
}

export function samePluginTabState(a: PluginTabState, b: PluginTabState): boolean {
  return a.kind === b.kind && ("reason" in a ? a.reason : undefined) === ("reason" in b ? b.reason : undefined);
}
