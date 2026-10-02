/**
 * What the session Summary card shows, read off the transcript and the roster (#1031).
 *
 * Pure, like `transcript/board.ts` that it builds on: no React, no store. The card has four
 * sections and each is one derivation here, so the question "why is this row on the card" has a
 * table-driven test rather than a screenshot.
 *
 * - **Plan** is `agentBoard(...).plan` unchanged: the newest checklist in the session.
 * - **Subagents** are *session-wide*, unlike the board's rows, which are scoped to the current turn.
 *   The card is a summary of the whole conversation — Codex's lists every agent the chat ever
 *   started — so it reads `useSessionSubagents` (the same list as the per-turn "Subagents (N)"
 *   card and a subagent tab's header, so the three agree on every status), merged with any roster
 *   child that no delegation in the loaded transcript names.
 * - **Outputs** are the files the agent wrote or edited, newest first, from the diff model.
 * - **Sources** are `transcript/mcp.ts`'s roster; nothing to derive here.
 */

import type { SessionEventMsg, SessionSummary } from "@cadre/protocol";
import { aggregateEdits, sessionEdits, type FileChangeKind } from "../../diff/fileEdits.js";
import { imagesOfToolCall } from "../transcript/turnImages.js";
import { agentBoard, type AgentBoard, type SubagentStatus } from "../transcript/board.js";
import type { SessionSubagent } from "../../hooks/useSessionSubagents.js";

/**
 * The panel width at and above which the card is pinned beside the text column by default.
 *
 * The one breakpoint of the card, and a design token (`docs/design-system.md`, "Shape and density").
 *
 * **Derived from the margin, because the card floats** (owner, 2026-10-01: "the chat should be in the
 * middle and do not consider the width of the panel. the panel should be like a floating panel").
 * The column is centred on the pane and no longer reserves a gutter, so the space the card may
 * occupy is whatever margin the centring leaves: `(pane - --chat-measure) / 2` on each side, less the
 * floor margin `chat-column` keeps. The card needs {@link SUMMARY_CARD_WIDTH_REM} plus its own
 * {@link SUMMARY_CARD_INSET_REM} inset out of that margin, and {@link SUMMARY_CARD_GAP_REM} of air
 * between the two.
 *
 * **The number below is a literal, and the pieces do not compute it.** An earlier draft of this
 * comment claimed writing the breakpoint "as a sum of the pieces" kept it from drifting; it does
 * not, and cannot without reading `--chat-measure` out of CSS at runtime. What the constants beside
 * it *are* used for is narrower: `SUMMARY_CARD_WIDTH_REM` is the card's width and the others are
 * stated for a reader. **Changing `--chat-measure`, the card's width or the root font size means
 * changing this literal by hand**, and `e2e/composer-column.spec.ts` and `summary-card.spec.ts`
 * assert the modes at widths that would notice. (An independent review caught the false claim.)
 *
 * `--chat-measure` is 46rem (736px) and the root font size is 16px, so the margin reaches the card
 * at 736 + 2 × (288 + 12 + 24) = 1384px. This 1384px replaces the old 1100, which was measured
 * against the reserve rather than the margin - and the old breakpoint is now genuinely too small: at
 * 1100 the margin is (1100 - 736) / 2 = 182px, less than the card's 300px, so a card pinned there
 * would sit on the text.
 */
export const SUMMARY_CARD_BREAKPOINT_PX = 1384;

/** The card's width, in rem. `w-72` in Tailwind's scale — the popover primitive's own width. */
export const SUMMARY_CARD_WIDTH_REM = 18;
/** Its inset from the panel's top-right corner, in rem (`top-3 right-3`). */
export const SUMMARY_CARD_INSET_REM = 0.75;
/** The air kept between the text column and the card while it is pinned, in rem. */
export const SUMMARY_CARD_GAP_REM = 1.5;

/**
 * The gutter the transcript's scroll box gives up on the right while the card is pinned.
 *
 * **Zero, and kept as a named constant rather than deleted** so the places that still read the
 * custom property (`transcript-rounds.spec.ts`, the card's own tests) keep a value to assert against
 * and the intent stays legible: the column is centred on the pane and the card floats over the
 * margin beside it, so there is nothing to reserve. It is *not* a leftover of the reserve design -
 * that would have made the text off-centre, which is the defect this replaced.
 */
export const SUMMARY_CARD_RESERVE_REM = 0;

/** `wide`: pinned in the margin beside the centred text column. `narrow`: a popover over it. */
export type SummaryCardMode = "wide" | "narrow";

/**
 * Which mode a panel is in. Wide needs the width **and** a panel to itself: in multi-panel mode
 * every pane is somebody's neighbour, and a card pinned open in each of them would put the same
 * chrome on screen once per pane. `visiblePanels` counts this one.
 *
 * Content is **not** an input (#1063, the owner: "if no plan / sub agent, the empty panel should
 * still be shown"). A brand-new chat pins its card like any other; each section says what it is
 * waiting for. The gutter is reserved whether the card is open or not, so an empty card costs the
 * column nothing it would not have given up anyway.
 */
export function summaryCardMode(width: number, visiblePanels: number): SummaryCardMode {
  return width >= SUMMARY_CARD_BREAKPOINT_PX && visiblePanels <= 1 ? "wide" : "narrow";
}

/** The persisted default for each mode. See `SessionState.summaryCard`. */
export interface SummaryCardPrefs {
  readonly wide: boolean;
  readonly narrow: boolean;
}

/** Out of the box: pinned when there is room, behind the toggle when there is not. */
export const DEFAULT_SUMMARY_CARD_PREFS: SummaryCardPrefs = { wide: true, narrow: false };

/** A stored value, validated: anything that is not literally a boolean takes the default. */
export function loadSummaryCardPrefs(raw: unknown): SummaryCardPrefs {
  const value = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  return {
    wide: typeof value.wide === "boolean" ? value.wide : DEFAULT_SUMMARY_CARD_PREFS.wide,
    narrow: typeof value.narrow === "boolean" ? value.narrow : DEFAULT_SUMMARY_CARD_PREFS.narrow,
  };
}

// ---------------------------------------------------------------------------------------------
// What the reader has folded, and how far the Subagents list is unfolded
// ---------------------------------------------------------------------------------------------

/**
 * Every section the card can draw, in the order `SummaryBody` puts them.
 *
 * A **list of ids rather than a map of defaults**, because every one of them starts expanded: the
 * default is the absence of an entry, exactly as `collapsedMachines` and `roundMemory` work. Naming
 * them here is what lets the loader drop a key that is no longer a section - a rename or a section
 * that is deleted would otherwise leave an unreadable entry in the document for ever.
 *
 * The git ids come from `GitSections.tsx` and are named here rather than imported: this module is
 * the card's derivation and holds no JSX, and `git/` is the boundary meant to move into a plugin
 * wholesale (`docs/design-system.md`, "The git sections are a plugin boundary"). A section id is a
 * string on both sides of that boundary; an import is not.
 */
export const SUMMARY_SECTION_IDS = [
  "plan",
  "loop",
  "subagents",
  "shells",
  "outputs",
  /**
   * The git group (#1157): one title that folds Branch, Commits and Uncommitted changes together.
   * It wraps the three `git-*` ids below rather than replacing them -- they keep their own folds --
   * so it is a section id here for the same reason they are: `useSectionFold` persists a fold by
   * id, and the loader drops any id this list does not name.
   */
  "git",
  "git-branch",
  "git-commits",
  "git-changes",
  "git-prs",
  "git-issues",
  "sources",
] as const;

/** The built-in sections' ids, as a union. */
export type BuiltinSectionId = (typeof SUMMARY_SECTION_IDS)[number];

/**
 * Any section the card draws: a built-in, or a plugin's contributed one.
 *
 * A plugin section's id is `` `${pluginId}:${contributionId}` `` (`summarySections.ts`), so it
 * cannot be enumerated here - the roster decides it at runtime. That is why {@link SUMMARY_SECTION_IDS}
 * is a list of the built-ins and the validator below accepts both shapes: a stored key that is not a
 * built-in is kept only if it looks like a plugin section, which keeps a renamed built-in from
 * lingering for ever while letting a plugin's fold survive the roster reloading.
 */
export type SummarySectionId = BuiltinSectionId | (string & {});

/**
 * The reader's fold, one entry per section. **Global, not per workspace, machine or session.**
 *
 * The same argument `SessionState.summaryCard` records for the card itself: it describes how this
 * person likes to read a chat, and a section that refolded itself in every new conversation would
 * be re-folded forever. The card's own open/closed is global per mode, so a global per-section
 * default is the consistent choice - and it is the one that survives the case the owner named,
 * where the panel closes and reopens and the fold has to still be there.
 *
 * Sparse in the same way {@link collapsedMachines} is: an absent entry means "expanded", so the
 * document does not grow a row per section the reader has never touched. Only `true` is stored.
 */
export type SummaryCardSections = Partial<Record<string, true>>;

/**
 * How many **plugin** sections' folds to keep. Built-in sections are not counted and never
 * evicted - see {@link trimFolds}.
 *
 * A plugin section's id is minted per contribution, so a reader who installs and uninstalls plugins
 * over months would otherwise accumulate one row each in a document that is rewritten whole. Same
 * argument and same code shape as the `roundMemory` cap.
 */
export const MAX_REMEMBERED_SECTIONS = 128;

/**
 * Whether a stored key still names a section.
 *
 * A built-in is checked against the list, so a rename or a deleted section takes its entry with it
 * rather than lingering in the document for ever. A plugin section is `id:contribution`, which this
 * module cannot enumerate - the roster is not its business - so its shape is checked and the entry
 * kept. Losing a plugin's fold when the roster reloads would be worse than keeping one entry for a
 * plugin that has since been uninstalled, and the cap below bounds the second case.
 */
function isSectionId(value: string): boolean {
  if (isBuiltinSection(value)) return true;
  /*
    A plugin section's shape, and **no control characters**. The exclusion is not tidiness: the
    card reads the fold set as one string joined by NUL (`useSectionFolds`, because the snapshot is
    compared with `Object.is`), so a stored key carrying a NUL would split into two set members on
    the way back out - losing the real key and folding a section nobody touched. A plugin manifest
    id has no business holding a control character, so refusing them costs nothing legitimate. An
    outside review caught this.
  */
  return /^[^:\s\p{Cc}]+:[^:\s\p{Cc}]+$/u.test(value);
}

/** One of the card's own sections, as opposed to a plugin's. */
function isBuiltinSection(value: string): boolean {
  return (SUMMARY_SECTION_IDS as readonly string[]).includes(value);
}

/**
 * A stored value, validated: an id that is no longer a section takes its entry with it, and
 * anything that is not literally `true` is dropped rather than read as "collapsed".
 *
 * Same strictness as `loadSummaryCardPrefs` and for the same reason - the document is
 * hand-editable and older launches wrote versions of it that knew nothing about this field.
 */
export function loadSummaryCardSections(raw: unknown): SummaryCardSections {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const sections: SummaryCardSections = {};
  for (const [id, folded] of Object.entries(raw as Record<string, unknown>)) {
    if (folded === true && isSectionId(id)) sections[id] = true;
  }
  return trimFolds(sections);
}

/**
 * Bound the **plugin** entries; never evict a built-in one.
 *
 * The cap exists because a plugin section's id is minted per contribution, so a reader who installs
 * and uninstalls plugins accumulates them without limit. A built-in id is one of
 * {@link SUMMARY_SECTION_IDS} - a fixed list - so built-ins cannot grow the map at
 * all, and evicting one could only ever drop a fold the reader made on purpose. An earlier revision
 * trimmed every key by recency and an outside review pointed out the consequence: an early `plan`
 * fold, followed by enough plugin folds, was silently forgotten on the next launch.
 *
 * Plugin entries keep insertion order, which is recency order because {@link rememberSectionFold}
 * deletes before it sets - so the oldest plugin decision goes first.
 */
function trimFolds(sections: SummaryCardSections): SummaryCardSections {
  const ids = Object.keys(sections);
  const plugin = ids.filter((id) => !isBuiltinSection(id));
  if (plugin.length <= MAX_REMEMBERED_SECTIONS) return sections;
  const keep = new Set(plugin.slice(plugin.length - MAX_REMEMBERED_SECTIONS));
  const trimmed: SummaryCardSections = {};
  // Insertion order preserved, so the result is still a recency-ordered map.
  for (const id of ids) if (isBuiltinSection(id) || keep.has(id)) trimmed[id] = true;
  return trimmed;
}

/**
 * Fold or unfold one section, or return the map unchanged when the call would change nothing.
 *
 * **By identity**, like `rememberRound` and `rememberSubagentsView`, so the store's `next ===
 * current` test is the single no-op guard - which matters more here than anywhere else, because
 * every section of every open card calls this on every render. A setter that wrote unconditionally
 * would rewrite the whole settings document per streamed token.
 */
export function rememberSectionFold(
  sections: SummaryCardSections,
  id: string,
  folded: boolean,
): SummaryCardSections {
  if ((sections[id] === true) === folded) return sections;
  const copy = { ...sections };
  // Delete before set, so insertion order stays *recency* order and the cap evicts the oldest
  // decision rather than the one in use -- `roundMemory.rememberRound` records the same trap.
  delete copy[id];
  if (folded) copy[id] = true;
  return trimFolds(copy);
}

/**
 * How far the Subagents section is unfolded, per session.
 *
 * Three states, and the names are the states rather than the number of rows drawn - the rows move
 * underneath them as agents start and finish:
 *
 * - `default` - at most {@link SUBAGENT_PAGE} running agents. More than that fold behind a
 *   "N more running agents" control, which is the state's own way into {@link allRunning}.
 * - `allRunning` - every running agent, with the completed ones still behind their own control.
 * - `all` - everything the session ran, running and completed.
 *
 * Stored sparsely: `default` is the absence of an entry, so a session nobody unfolded leaves
 * nothing in the document. See {@link SummarySubagentsPrefs}.
 */
export type SummarySubagentsView = "default" | "allRunning" | "all";

/**
 * The view each session's Subagents section is in, by session id.
 *
 * **Per session, unlike the section fold.** The argument for going global on the fold is that it
 * describes how a person reads a chat; this one does not - it is a claim about *one conversation's*
 * agents ("show me the other twelve"), and a session that had 40 subagents should not leave the
 * next chat's section unfolded on its behalf. The owner's own words are "in the panel of
 * subagents", and the section is the panel.
 *
 * Uncapped: keys are bounded by sessions the reader has actually unfolded a long subagent list in,
 * unlike the `cwd:` keys that forced a cap on `selectionMemory`. `loadSummarySubagents` still
 * validates every entry, for `loadCollapsedMachines`' reason.
 */
export type SummarySubagentsPrefs = Record<string, Exclude<SummarySubagentsView, "default">>;

/**
 * How many sessions' unfolded views to keep.
 *
 * **Capped, and the cap is the point.** This rides in the `cadre.settings` blob beside the theme,
 * which is rewritten whole on every write, and a key is minted per session the reader ever
 * unfolded - a conversation count with no bound. Uncapped, it would be the one value in that
 * document that grows for ever, which is the argument `roundMemory.ts` and `selectionMemory`
 * already record and the same code shape they use to answer it.
 *
 * Bounded by clicks rather than by session count: reaching the cap takes this many deliberate
 * unfoldings, so it is generous on purpose.
 */
export const MAX_REMEMBERED_SUBAGENT_VIEWS = 256;

/**
 * Keep the most recently written entries.
 *
 * Least recently written first, which insertion order gives: {@link rememberSubagentsView} spells
 * out why it re-inserts a key rather than writing it in place.
 */
function trimViews(views: SummarySubagentsPrefs): SummarySubagentsPrefs {
  const ids = Object.keys(views);
  if (ids.length <= MAX_REMEMBERED_SUBAGENT_VIEWS) return views;
  const trimmed: SummarySubagentsPrefs = {};
  for (const id of ids.slice(ids.length - MAX_REMEMBERED_SUBAGENT_VIEWS)) {
    const view = views[id];
    if (view !== undefined) trimmed[id] = view;
  }
  return trimmed;
}

/**
 * Record one session's view, or drop its entry when it goes back to `default`.
 *
 * The delete before the set is what makes insertion order *recency* order - JS preserves insertion
 * order for string keys, so re-writing a key in place would leave it where it was first written and
 * {@link trimViews} would evict entries the reader is actively using. `roundMemory.rememberRound`
 * records the same trap; this is the same shape deliberately.
 *
 * Returned **by identity** when the write would change nothing, so the store above can use
 * `next === current` as its no-op guard rather than a comparison it would have to keep in step with
 * this function - which is also what keeps a re-render from rewriting the settings document.
 */
export function rememberSubagentsView(
  views: SummarySubagentsPrefs,
  sessionId: string,
  view: SummarySubagentsView,
): SummarySubagentsPrefs {
  const next = view === "default" ? undefined : view;
  if (next === undefined && !Object.hasOwn(views, sessionId)) return views;
  if (next !== undefined && views[sessionId] === next && Object.keys(views)[Object.keys(views).length - 1] === sessionId) {
    return views;
  }
  const copy = { ...views };
  delete copy[sessionId];
  if (next !== undefined) copy[sessionId] = next;
  return trimViews(copy);
}

/**
 * The stored document, with anything that is not one of the two unfolded states dropped and the cap
 * applied.
 *
 * Validated on the way in rather than trusted, for `loadCollapsedMachines`' reason: this file is
 * hand-editable, and older launches wrote versions of it that knew nothing about this field. Trimmed
 * on the way in as well as on the way out, so lowering the cap in a future build takes effect for
 * documents already on disk rather than only for the next write.
 */
export function loadSummarySubagents(raw: unknown): SummarySubagentsPrefs {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const views: SummarySubagentsPrefs = {};
  for (const [sessionId, view] of Object.entries(raw as Record<string, unknown>)) {
    if (view === "allRunning" || view === "all") views[sessionId] = view;
  }
  return trimViews(views);
}

/**
 * Running agents the section lists before it folds the rest away (the owner: "at most 5 running
 * agents"). Its own constant rather than `SectionKit`'s `LIST_LIMIT`, which is the same number
 * today for the `↓ N more` overflow every other section uses: the two are different rules - this
 * one counts *running* agents, that one counts rows - and sharing a constant would make changing
 * either look safe when it is not.
 */
export const SUBAGENT_PAGE = 5;

/** What the Subagents section draws, given the session's rows and its stored view. */
export interface SubagentGroups {
  readonly running: readonly SummarySubagent[];
  /** Completed, failed and cancelled - one group. See {@link summarySubagents} for the ordering. */
  readonly done: readonly SummarySubagent[];
  /** How many running agents the control would reveal; `undefined` when none are hidden. */
  readonly moreRunning: number | undefined;
  /** How many completed agents the control would reveal; `undefined` when none are hidden. */
  readonly moreDone: number | undefined;
  /** Where a press on the completed control lands. */
  readonly next: SummarySubagentsView | undefined;
  /** Whether the rows are in an unfolded state, and so belong in a scroll region. */
  readonly unfolded: boolean;
}

/**
 * The section's three states, as the rows to draw and the controls under them.
 *
 * A pure function of (rows, view) so the rules are table-testable rather than read off a component,
 * which is what the rest of this module does and for the same reason: "why is this row on the card"
 * should be a test, and a live list that re-groups as agents start and finish is exactly where an
 * off-by-one in a count stops being obvious on screen.
 *
 * **The counts are always "not currently shown"** - `rows.length - drawn` rather than a stored
 * number - so an agent that finishes while the reader is in `allRunning` moves into the completed
 * group and both controls re-count themselves on that render. Nothing here is cached.
 */
export function subagentGroups(rows: readonly SummarySubagent[], view: SummarySubagentsView): SubagentGroups {
  const running = rows.filter((row) => row.status === "running");
  const done = rows.filter((row) => row.status !== "running");
  /*
    A view that has nothing left to reveal falls back to `default` rather than being honoured. Two
    ways in: the reader stored `allRunning` and the session later has 5 or fewer running agents
    (which is every session, eventually), or a hand-edited document names a state that does not
    exist. Either way the honest answer is the one with the fewest rows hidden.
  */
  const effective: SummarySubagentsView = view === "allRunning" && running.length <= SUBAGENT_PAGE ? "default" : view;

  if (effective === "all") {
    return {
      running,
      done,
      moreRunning: undefined,
      moreDone: undefined,
      next: undefined,
      unfolded: true,
    };
  }

  if (effective === "allRunning") {
    const moreDone = done.length - SUBAGENT_PAGE;
    return {
      running,
      done: done.slice(0, SUBAGENT_PAGE),
      moreRunning: undefined,
      moreDone: moreDone > 0 ? moreDone : undefined,
      next: moreDone > 0 ? "all" : undefined,
      unfolded: true,
    };
  }

  /*
    `default`. Running agents come first and are the only group that can fold the state onwards: a
    turn that fanned out past the page is the case the owner named, and the completed ones are
    history the reader reaches deliberately. So while more than a page is running, the completed
    group is not drawn at all - showing five of them under five running agents would put two
    controls on one section and two answers to "what is this list".
  */
  if (running.length > SUBAGENT_PAGE) {
    return {
      running: running.slice(0, SUBAGENT_PAGE),
      done: [],
      moreRunning: running.length - SUBAGENT_PAGE,
      moreDone: undefined,
      next: undefined,
      unfolded: false,
    };
  }
  const moreDone = done.length - SUBAGENT_PAGE;
  return {
    running,
    done: done.slice(0, SUBAGENT_PAGE),
    moreRunning: undefined,
    moreDone: moreDone > 0 ? moreDone : undefined,
    // Straight to `all`: there is nothing left to reveal in the running group, so an intermediate
    // state would draw the same rows under a control that had already done its job.
    next: moreDone > 0 ? "all" : undefined,
    unfolded: false,
  };
}

// ---------------------------------------------------------------------------------------------
// Subagents
// ---------------------------------------------------------------------------------------------

/**
 * The agent board over the **whole session** rather than the current turn.
 *
 * `agentBoard` forgets finished delegations and shells at every prompt, which is right for a strip
 * about the turn in front of the reader and wrong for a summary of the conversation: a child that
 * failed two prompts ago would come back from the roster as merely "done". The board's only turn
 * boundary is the `user_message`, so reading it without them keeps every row with its real status
 * and times; the plan is the newest either way.
 */
export function sessionBoard(events: readonly SessionEventMsg[]): AgentBoard {
  return agentBoard(events.filter((event) => event.event.kind !== "user_message"));
}

/**
 * One row of the Subagents section.
 *
 * The interface the card renders against, deliberately wider than what the transcript supplies
 * today: `activity` and `tokens` are the Claude CLI's columns, which the vendors report live and
 * CADRE does not consume yet. The row draws each column **only when present**, so a source that
 * fills them in later changes no rendering code.
 */
export interface SummarySubagent {
  /** Stable React key: the spawn call when there is one, else the child's session. */
  readonly key: string;
  /** What to call it. Untrusted model output — render as text. */
  readonly name: string;
  readonly status: SubagentStatus | "cancelled";
  /** The child's own session, when discovery has adopted it: what makes the row openable. */
  readonly sessionId?: string | undefined;
  readonly startedAt?: string | undefined;
  readonly endedAt?: string | undefined;
  /** What it is doing right now, when known. */
  readonly activity?: string | undefined;
  /** Tokens it has used, when known. */
  readonly tokens?: number | undefined;
}

/** A child as this module needs it: the roster's summary, and what to call it. */
export interface SummaryChild {
  readonly session: SessionSummary;
  readonly title: string;
}

/**
 * The session's subagents, running ones first: every delegation (`useSessionSubagents`, which knows
 * each one's status, times, and - once the child's transcript is here - its activity), then any child
 * in the roster no delegation accounts for.
 *
 * A roster child with no row is **done**, by `joinSubagents`' reasoning: nothing reports a
 * subagent's liveness except the parent's spawn call, and a child no delegation in the loaded
 * transcript names was spawned before it (paged-out history) and has long since finished.
 *
 * The name is the delegation's own one-line description ("Write the migration") where there is one:
 * it is short and says what the agent was asked to do, where a child's derived title is usually the
 * first line of its whole brief. A roster child with no delegation has only its title.
 */
export function summarySubagents(runs: readonly SessionSubagent[], children: readonly SummaryChild[]): SummarySubagent[] {
  const out: SummarySubagent[] = [];
  const claimed = new Set<string>();
  for (const run of runs) {
    if (run.sessionId !== undefined) claimed.add(run.sessionId);
    out.push({
      key: run.toolCallId,
      name: run.description,
      status: run.status === "completed" ? "done" : run.status,
      sessionId: run.sessionId,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      // The adapter's live report, when there is one, is current. Without one, the card's own live
      // readout of the child's transcript (`sessionActivity`, which knows thinking and a returned
      // call) beats the hook's simpler transcript reading, so that is left to the card.
      ...(run.reported === true && run.activity !== undefined ? { activity: run.activity } : {}),
      tokens: run.tokens,
    });
  }
  for (const child of children) {
    if (claimed.has(child.session.sessionId)) continue;
    out.push({
      key: child.session.sessionId,
      name: child.title,
      status: "done",
      sessionId: child.session.sessionId,
      startedAt: child.session.startedAt,
    });
  }
  // Running work first, then history, each oldest first: a long list folds behind `↓ N more`, and
  // what is happening now must never be the part that folds away.
  return out.sort(
    (a, b) => Number(b.status === "running") - Number(a.status === "running") || compareStamps(a.startedAt, b.startedAt),
  );
}

function compareStamps(a: string | undefined, b: string | undefined): number {
  const x = a === undefined ? Number.NaN : Date.parse(a);
  const y = b === undefined ? Number.NaN : Date.parse(b);
  // Unknown sorts last, and keeps its place among other unknowns (the sort is stable).
  if (Number.isNaN(x)) return Number.isNaN(y) ? 0 : 1;
  if (Number.isNaN(y)) return -1;
  return x - y;
}

// ---------------------------------------------------------------------------------------------
// Outputs
// ---------------------------------------------------------------------------------------------

/** One file the session produced. */
export interface SummaryOutput {
  /** As the edit model (`diff/fileEdits.ts`) has it — the key the Review tab scrolls to. */
  readonly path: string;
  /** The last path segment, for the row. */
  readonly name: string;
  /** Drawn and opened as an image rather than as a diff. */
  readonly image: boolean;
  readonly change: FileChangeKind;
  readonly added: number;
  readonly removed: number;
  /** A whole-file write whose earlier contents nobody reported: its counts say nothing. */
  readonly rewritten: boolean;
}

const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|svg|bmp|avif|ico)$/iu;

/**
 * The files the agent wrote or edited, **newest first**, each once — read off the per-turn diff
 * model (`diff/fileEdits.ts`, #1041) rather than a second parse of the edit tools, so the card and
 * the Review tab cannot disagree about which files a session touched or by how much. Only applied
 * edits count (that model drops failed and pending ones), and a deleted file is not an output:
 * there is nothing left to open.
 *
 * Images the agent *generated* rather than wrote (Codex's `image_generation`, which saves a file and
 * reports its path) come from the chat images work's reader (`transcript/turnImages.ts`, #1045),
 * newest first, ahead of the edited files: a picture is usually the thing that was asked for.
 */
export function sessionOutputs(events: readonly SessionEventMsg[]): SummaryOutput[] {
  /*
    The whole session aggregated at once, the way the Review tab's session scope does it, so a file
    deleted or renamed in a later turn is listed as what it ended as (or not at all), and its counts
    are the session's rather than one turn's. Newest first by each file's last edit.
  */
  const edits = sessionEdits(events).turns.flatMap((turn) => turn.edits);
  const position = new Map(edits.map((edit, index) => [edit, index]));
  const files = aggregateEdits(edits).sort(
    (a, b) => (position.get(b.edits.at(-1)!) ?? 0) - (position.get(a.edits.at(-1)!) ?? 0),
  );
  const deleted = new Set(files.filter((file) => file.change === "deleted").map((file) => file.path));
  const out: SummaryOutput[] = [];
  const seen = new Set<string>();
  for (const path of generatedImagePaths(events).reverse()) {
    if (seen.has(path) || deleted.has(path)) continue;
    seen.add(path);
    out.push({ path, name: basename(path), image: true, change: "added", added: 0, removed: 0, rewritten: true });
  }
  for (const file of files) {
    if (file.change === "deleted" || seen.has(file.path)) continue;
    seen.add(file.path);
    out.push({
      path: file.path,
      name: basename(file.path),
      image: IMAGE_EXT.test(file.path),
      change: file.change,
      added: file.added,
      removed: file.removed,
      rewritten: file.rewritten,
    });
  }
  return out;
}

/**
 * The image files the session's tool calls produced, in order, read through `imagesOfToolCall` — the
 * one table of vendor shapes that decides what counts as an image. Inline image blocks carry no file
 * to list, so only `file` images are kept; a call still running or failed produced nothing.
 */
function generatedImagePaths(events: readonly SessionEventMsg[]): string[] {
  const calls = new Map<string, { name: string; input: unknown }>();
  const out: string[] = [];
  for (const event of events) {
    const data = typeof event.event.data === "object" && event.event.data !== null ? (event.event.data as Record<string, unknown>) : {};
    const id = typeof data.toolCallId === "string" ? data.toolCallId : undefined;
    if (id === undefined) continue;
    if (event.event.kind === "tool_call" && typeof data.name === "string") {
      calls.set(id, { name: data.name, input: data.input });
    } else if (event.event.kind === "tool_result") {
      const call = calls.get(id);
      if (call === undefined || data.isError === true) continue;
      const output = typeof data.output === "string" ? data.output : JSON.stringify(data.output ?? "");
      for (const image of imagesOfToolCall({ toolCallId: id, toolName: call.name, input: call.input, output, running: false, failed: false })) {
        if (image.kind === "file" && !out.includes(image.path)) out.push(image.path);
      }
    }
  }
  return out;
}

function basename(path: string): string {
  const parts = path.split(/[/\\]/u).filter((part) => part !== "");
  return parts.at(-1) ?? path;
}
