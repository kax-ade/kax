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
 * `no-document`: the roster names no frame document for the contribution (the package's fact).
 * `no-loader`: this build ships no loader frame to show any document in (the app's fact; only the
 * controller produces it, from `pluginFrameLoader.ts`'s `blocked`). Two reasons, because the copy
 * for one blames the package and for the other the build, and a reader should not be told the wrong one.
 */
export type PluginTabGone = "disabled" | "no-document" | "no-loader" | "session-ended";
export type PluginTabState =
  | { kind: "live" }
  | { kind: "waiting"; reason: PluginTabWaiting }
  | { kind: "gone"; reason: PluginTabGone };

export interface PluginTabFacts {
  level: PluginScopeLevelMsg;
  /**
   * The gating machine's roster names a frame document for this contribution -- an editor or widget
   * `entry` in the package the machine holds (`pluginFrames.ts`'s `pluginFrameEntry`). Read only once
   * `roster` has answered: before that the roster entry does not exist to be read, so the fact is
   * `false` for the same reason the roster is `unknown`, and says nothing about the contribution.
   */
  hasDocument: boolean;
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
  // An app tab is bound to no machine that could be missing; only the roster that gates it (an
  // app-level widget is still switched on per machine until the app-wide installed set exists) speaks.
  if (facts.level === "app") {
    if (facts.roster === "unknown") return { kind: "waiting", reason: "roster-pending" };
    if (facts.roster === "disabled") return { kind: "gone", reason: "disabled" };
    // Enabled, and yet nothing to show: the roster declares the contribution but names no frame
    // document for it (a service, a theme). Terminal for as long as that roster stands.
    if (!facts.hasDocument) return { kind: "gone", reason: "no-document" };
    return { kind: "live" };
  }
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
