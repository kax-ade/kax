/**
 * Which of the three Node sources a machine is set to, and what each one can offer.
 *
 * # Why this is derived rather than stored
 *
 * There is **no mode field on the wire**, and this adds none. `machine.node.write` carries one
 * value: an explicit path, or `null`. The daemon then resolves `configured → system → managed`
 * (`crates/cadred/src/node_runtime.rs`), so the stored path is the whole of the machine's intent and
 * everything a picker needs is recoverable from it.
 *
 * That makes "Bundled" the interesting case. Clearing the path cannot select it: with a system Node
 * present, clearing lands on *system*, because that is what the resolution order says. So choosing
 * Bundled **writes the managed binary's own path**, and reading it back is the mirror — a configured
 * path equal to the managed one is Bundled rather than Custom. One value on the wire, three
 * selections on screen, no protocol change (design 2026-09-06 §D6).
 */

import { usesWindowsPaths, type PathStyle } from "@cadre/protocol";
import type { NodeRuntimeResolutionMsg } from "@cadre/protocol";

/** The three rows, in the order they are offered. */
export const NODE_SOURCES = ["system", "custom", "bundled"] as const;
export type NodeSource = (typeof NODE_SOURCES)[number];

/** A working fallback must not validate a configured executable that failed its own probe. */
export function nodeRuntimeReady(resolution: NodeRuntimeResolutionMsg | undefined): boolean {
  return resolution?.node != null && (resolution.configured == null
    || (resolution.configured.error === null && resolution.configured.version !== null));
}

/**
 * Are these the same file, by **the machine's** path rules rather than the reader's?
 *
 * A Windows daemon's `C:\...` and `c:\...` are one path and a Linux daemon's `/a` and `/A` are two,
 * and the reader may be sitting at neither — this page renders for a remote machine as well. The
 * style comes off the machine row for that reason; absent, `usesWindowsPaths` infers it from the
 * path itself, which is the same fallback `session-list` uses.
 *
 * Separators are normalised as well as case, because the daemon reports what it joined and a person
 * may type the other slash.
 */
export function samePath(a: string, b: string, style: PathStyle | undefined): boolean {
  const windows = usesWindowsPaths(style, a);
  const clean = (value: string) => {
    const slashed = windows ? value.replace(/\\/g, "/") : value;
    return windows ? slashed.toLowerCase() : slashed;
  };
  return clean(a) === clean(b);
}

/**
 * Which row is selected.
 *
 * Reads `configured` **alone**: it is the only thing the machine stores, so it is the only thing
 * that can express a choice. `resolution.node` is what is *running*, which is a different question
 * — a custom path that does not run leaves the daemon on system, and a picker that followed
 * `node.source` would silently move the reader's selection to a row they did not choose.
 */
export function selectedNodeSource(
  resolution: NodeRuntimeResolutionMsg,
  style: PathStyle | undefined,
): NodeSource {
  const configured = resolution.configured;
  if (configured === null) return "system";
  const managed = resolution.managed;
  if (managed !== null && samePath(configured.path, managed.path, style)) return "bundled";
  return "custom";
}

/**
 * What a row can do right now, and why not when it cannot.
 *
 * `reason` is the machine's own words wherever it has any: `systemError` is the resolver's sentence
 * about what it saw on `PATH`. Never composed here — a page that paraphrased a diagnosis would be
 * inventing one.
 */
export interface NodeSourceState {
  source: NodeSource;
  /** Can this row be *chosen*? Custom always can; the other two need something to point at. */
  selectable: boolean;
  /** The runtime this row would supply, when it has one. */
  located: { path: string; version: string } | null;
  /** Why it cannot be chosen, from the daemon. Absent when it can, or when nobody said. */
  reason?: string;
}

/**
 * What the Bundled row's button offers, or `null` when it has nothing to offer.
 *
 * - `download` — nothing installed. The row cannot be selected until this runs.
 * - `update` — one is installed, but CADRE now ships a different version.
 *
 * The second arm is a regression this exists to close, found by an independent review. The old page
 * offered Download whenever the managed runtime was not the one *running*, which incidentally kept a
 * re-download reachable; gating it on "nothing installed" took that away, and with it the only route
 * to a newer bundled Node once an older one was on disk.
 *
 * Compared as strings rather than parsed: `managedVersion` is what the daemon says it would install
 * and `managed.version` is what `node --version` printed, so anything but equality is a difference
 * worth offering — and a semver parse here would be this page inventing an opinion about which of
 * two versions is newer, which the daemon has not asked it to have.
 */
export function bundledAction(resolution: NodeRuntimeResolutionMsg): "download" | "update" | null {
  if (resolution.managed === null) return "download";
  return resolution.managed.version === resolution.managedVersion ? null : "update";
}

export function nodeSourceStates(
  resolution: NodeRuntimeResolutionMsg,
  style?: PathStyle,
): NodeSourceState[] {
  /*
    **A configured path that *is* the managed one belongs to Bundled, not to Custom.**

    Both rows read `configured`, so under a Bundled selection the Custom row was advertising the
    downloaded binary as though the reader had chosen it — the same path, the same version, printed
    twice under two different headings. Caught in the first screenshot of this page.
  */
  const configured = selectedNodeSource(resolution, style) === "custom" ? resolution.configured : null;
  return [
    {
      source: "system",
      selectable: resolution.system !== null,
      located: resolution.system,
      ...(resolution.system === null && resolution.systemError !== null
        ? { reason: resolution.systemError }
        : {}),
    },
    {
      /*
        Always selectable, because choosing it is *typing a path* rather than picking something that
        already exists. A configured path that does not run is reported on the row — the daemon says
        why in `configured.error` — but it is still the machine's setting, and a picker that refused
        to show the reader their own broken choice would leave them unable to correct it.
      */
      source: "custom",
      selectable: true,
      located:
        configured !== null && configured.version !== null
          ? { path: configured.path, version: configured.version }
          : null,
      ...(configured?.error != null ? { reason: configured.error } : {}),
    },
    {
      // Not until it is on disk: the write points at a file, so there has to be one to point at.
      // The Download beside the row is what makes it selectable, which is why this is not an error.
      source: "bundled",
      selectable: resolution.managed !== null,
      located: resolution.managed,
    },
  ];
}
