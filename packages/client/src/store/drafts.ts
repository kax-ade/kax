import type { PermissionMode, Vendor } from "@cadre/protocol";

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
  /** The project owning the current folder choice, when selected explicitly. */
  projectKey?: string;
  /** The sidebar project action that started the draft. Generic drafts have no sidebar row. */
  sourceProjectKey?: string;
  effort?: string;
  vendor?: Vendor;
  /** A model id as the vendor names it; `"default"` is the vendor's own convention, not a null. */
  model?: string;
  /**
   * How much of the approval gate this session should *start* with switched off.
   *
   * Absent is `ask`, which is the default and the state of every draft nobody has touched. Kept on
   * the draft rather than derived so the choice survives the pane being closed and reopened, like
   * every other thing this card asks — and dropped from the spawn when it is `ask`, so a spawn that
   * says nothing stays byte-identical to the one every surface sent before this control existed.
   */
  permissionMode?: PermissionMode;
  /** `"worktree.new"` or `"worktree.existing:<id>"`, encoded as `SpawnFlow` encoded it. */
  runIn?: string;
  text?: string;
}

export type DraftMap = Record<string, DraftChat>;

/**
 * The cap on **written-down** draft text. It is not a cap on what may be typed or sent.
 *
 * That distinction is the whole of #438. The number lived in {@link putDraft}, which is the store
 * value the composer's controlled textarea renders and `send` delivers -- so a 20 KB paste snapped
 * back to 8 192 characters in front of the person who pasted it and the session's first message was
 * the prefix, with nothing on screen saying a limit existed. It now applies at exactly one place,
 * {@link persistableDrafts}, and only to the copy going into the settings document.
 *
 * The bound itself is real: that document is rewritten whole on every write, so an unbounded paste
 * would make every later write -- a theme change, a collapsed machine -- pay for it. What bounds the
 * file is this cap times {@link MAX_DRAFTS}: 128 KiB x 32 = a 4.00 MiB worst case, measured at
 * 3.3 ms per `JSON.stringify`, and `queueConfigWrite` already coalesces latest-wins so that is once
 * per completed write rather than once per keystroke.
 *
 * 128 KiB rather than 8 KiB because 8 KiB did not hold a real prompt. Measured against this repo:
 * `CLAUDE.md` is 21 KB, `DESIGN.md` 73 KB, `store.ts` 113 KB -- pasting any one of them and asking a
 * question about it went over the old cap, and the largest source file here still fits under this
 * one. Raising it *silently* would have been the same defect with a longer fuse, which is why
 * {@link draftTextOverflows} exists and the composer draws a line when it is true.
 */
export const MAX_DRAFT_TEXT = 128 * 1024;

/**
 * Whether this text is longer than what a restart would bring back.
 *
 * Asked by the composer, so the one remaining truncation is announced where it happens rather than
 * discovered at the next launch. Nothing gates a send on it: the message is delivered whole.
 */
export function draftTextOverflows(text: string): boolean {
  return text.length > MAX_DRAFT_TEXT;
}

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
  // No cap on `text` here, deliberately (#438): the composer is a controlled textarea over this very
  // string, so a slice would be a slice of what somebody is looking at. See {@link MAX_DRAFT_TEXT}.
  const merged: DraftChat = { ...existing, ...patch, machineId };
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

/**
 * The drafts exactly as the settings document should hold them: durable ones only, text bounded.
 *
 * **The write path and only the write path.** `durableDrafts` runs in both directions -- see
 * `currentSettings` and the boot path in `store.ts` -- and this deliberately does not, because a cap
 * applied on the way *in* would make the older of two builds the one that eats a draft the newer one
 * saved whole. So the load path keeps `durableDrafts(loadDrafts(...))` and the cap lives here alone,
 * where it is one truncation, in one direction, that the composer has a sentence for
 * ({@link draftTextOverflows}).
 *
 * A draft that fits is passed through by identity rather than copied: this runs on every keystroke.
 *
 * ## What this does not save you from, and why it does not try
 *
 * A draft longer than *this* build's cap loads whole and then loses its tail at the next write -- and
 * that write can be anything, a theme change or a collapsed machine, with nobody looking at the
 * composer. Raised by an independent review, considered, and accepted rather than fixed:
 *
 * - It needs a **downgrade** to happen at all. Nothing this build writes can exceed the cap, so the
 *   only way to hold an over-cap draft is to have run a build whose cap was larger.
 * - The alternative is "never shorten a draft below what we found", which is a document with no
 *   upper bound at all and no way back down once one build has shipped a large cap. That trades a
 *   rare loss for a permanent one.
 * - The store keeps the text whole for the whole session either way, so the message still *sends*
 *   whole; what is lost is only what a restart brings back, which is what the note names.
 *
 * `trim` already does the same thing one level up -- a 33rd machine evicts a whole draft on the next
 * write, text and all, with no note anywhere -- so this is the document's existing contract rather
 * than a new concession.
 */
export function persistableDrafts(drafts: DraftMap): DraftMap {
  const kept: DraftMap = {};
  for (const [machineId, draft] of Object.entries(durableDrafts(drafts))) {
    kept[machineId] = draft.text !== undefined && draft.text.length > MAX_DRAFT_TEXT
      ? { ...draft, text: draft.text.slice(0, MAX_DRAFT_TEXT) }
      : draft;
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
    if (typeof candidate.projectKey === "string") draft.projectKey = candidate.projectKey;
    if (typeof candidate.sourceProjectKey === "string") draft.sourceProjectKey = candidate.sourceProjectKey;
    if (typeof candidate.effort === "string") draft.effort = candidate.effort;
    // Kept whole, however long (#438). A build whose cap was larger -- or smaller, and since grown --
    // wrote what it wrote, and slicing here would make *this* launch the one that lost the tail, one
    // launch after the launch that saved it kept it. `persistableDrafts` bounds the next write.
    if (typeof candidate.text === "string") draft.text = candidate.text;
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
