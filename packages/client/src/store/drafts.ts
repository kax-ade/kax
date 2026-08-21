import type { Vendor } from "@cadre/protocol";

/**
 * An unsent chat: what the composer has been told, before there is a session to tell it to.
 *
 * One per machine (design 2026-08-21 §2 D5). A draft exists from the moment `+` is pressed until
 * either the spawn it started reports `created` -- at which point its text is delivered as the
 * session's first message and the draft is retired -- or the user discards it.
 *
 * Persisted, including the text (D6). That is not a convenience: a spawn can fail after
 * `addDaemonProject` has already run, and the one thing that must not be lost in that window is what
 * the person actually wrote. Sending optimistically and clearing the draft would lose exactly that.
 */
export interface DraftChat {
  /** Redundant with the map key, and kept so a draft can be passed around as one value. */
  machineId: string;
  /** Absolute path on that machine. Unset until a folder is chosen. */
  path?: string;
  vendor?: Vendor;
  /** A model id as the vendor names it; `"default"` is the vendor's own convention, not a null. */
  model?: string;
  /** `"worktree.new"` or `"worktree.existing:<id>"`, encoded as `SpawnFlow` encoded it. */
  runIn?: string;
  text?: string;
}

export type DraftMap = Record<string, DraftChat>;

/**
 * The cap on stored draft text.
 *
 * The settings document is rewritten whole on every `saveSettings`, so an unbounded paste would make
 * every later write -- a theme change, a collapsed machine -- pay for it. 8 KiB is far above any
 * prompt someone types and far below the size at which the write becomes noticeable.
 */
export const MAX_DRAFT_TEXT = 8 * 1024;

/**
 * The cap on remembered drafts.
 *
 * Machine ids are not minted without bound the way `cwd:` keys are, so this is a backstop against a
 * client that has seen many machines over its life rather than a live pressure.
 */
export const MAX_DRAFTS = 32;

export function emptyDrafts(): DraftMap {
  return {};
}

/**
 * Merge a patch into one machine's draft, creating it if absent.
 *
 * The delete before the set is what makes insertion order *recency* order -- the same reason
 * `selectionMemory.write` does it -- so eviction discards the machine nobody has touched rather than
 * the one first seen.
 */
export function putDraft(drafts: DraftMap, machineId: string, patch: Partial<DraftChat>): DraftMap {
  const existing = drafts[machineId];
  const merged: DraftChat = { ...existing, ...patch, machineId };
  if (merged.text !== undefined) merged.text = merged.text.slice(0, MAX_DRAFT_TEXT);
  const next = { ...drafts };
  delete next[machineId];
  next[machineId] = merged;
  return trim(next);
}

/**
 * Whether a draft is a thing that exists, or only a pane someone has open.
 *
 * **The folder is what makes a new chat real.** Until one is chosen the draft cannot be sent, cannot
 * be told apart from every other empty one, and names nothing a reader would come looking for -- so
 * it lives exactly as long as its tab, and closing that tab is the end of it. Choosing a folder is
 * what promotes it: from there it is persisted, it keeps its row under the machine, and it survives
 * being closed, because from there it holds a decision worth losing.
 *
 * Text is deliberately not enough on its own. It would make a stray keystroke durable and leave a
 * row that cannot say where it would run, and the folder is the field the person has to fill in
 * anyway before anything can happen.
 */
export function draftIsDurable(draft: DraftChat | undefined): boolean {
  return draft !== undefined && draft.path !== undefined;
}

/**
 * The drafts worth writing to the settings document. See {@link draftIsDurable}.
 *
 * Filtered at the persistence boundary rather than at the write, so an in-flight draft is a normal
 * store entry for as long as its pane is open -- the pane, its row and the mint effect all read
 * `drafts[machineId]` and none of them should have to know about this.
 */
export function durableDrafts(drafts: DraftMap): DraftMap {
  const kept: DraftMap = {};
  for (const [machineId, draft] of Object.entries(drafts)) {
    if (draftIsDurable(draft)) kept[machineId] = draft;
  }
  return kept;
}

export function clearDraft(drafts: DraftMap, machineId: string): DraftMap {
  if (drafts[machineId] === undefined) return drafts;
  const next = { ...drafts };
  delete next[machineId];
  return next;
}

/**
 * Whether a draft has everything a spawn needs.
 *
 * Text is deliberately *not* part of this: the strip's controls and the message are two different
 * kinds of incomplete, and the composer says so with two different sentences.
 */
export function draftIsSpawnable(draft: DraftChat | undefined): boolean {
  return draft !== undefined && draft.path !== undefined && draft.vendor !== undefined && draft.model !== undefined;
}

/**
 * Parse a stored draft map defensively.
 *
 * Every layer is checked rather than asserted, and one bad entry costs that entry. Losing a draft is
 * a lost message; throwing here would be a client that cannot boot.
 */
export function loadDrafts(value: unknown): DraftMap {
  if (!value || typeof value !== "object" || Array.isArray(value)) return emptyDrafts();
  const drafts: DraftMap = {};
  for (const [machineId, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const candidate = entry as Record<string, unknown>;
    const draft: DraftChat = { machineId };
    if (typeof candidate.path === "string") draft.path = candidate.path;
    // Not validated against the `Vendor` enum on purpose: a client that read a draft written by a
    // newer build should keep the selection it cannot name, and the strip will show it as unknown
    // rather than silently switching the user to claude.
    if (typeof candidate.vendor === "string") draft.vendor = candidate.vendor as Vendor;
    if (typeof candidate.model === "string") draft.model = candidate.model;
    if (typeof candidate.runIn === "string") draft.runIn = candidate.runIn;
    if (typeof candidate.text === "string") draft.text = candidate.text.slice(0, MAX_DRAFT_TEXT);
    drafts[machineId] = draft;
  }
  return trim(drafts);
}

/** Least recently written first, which insertion order makes the front of the record. */
function trim(drafts: DraftMap): DraftMap {
  const keys = Object.keys(drafts);
  if (keys.length <= MAX_DRAFTS) return drafts;
  const trimmed: DraftMap = {};
  for (const key of keys.slice(keys.length - MAX_DRAFTS)) trimmed[key] = drafts[key];
  return trimmed;
}
