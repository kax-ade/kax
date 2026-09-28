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
 *   started — so the board's rows (which know running/failed and when) are merged with the roster's
 *   children (which outlive the turn that spawned them).
 * - **Outputs** are the files the agent wrote or edited, newest first, from the diff model.
 * - **Sources** are `transcript/mcp.ts`'s roster; nothing to derive here.
 */

import type { SessionEventMsg, SessionSummary } from "@cadre/protocol";
import { aggregateEdits, sessionEdits, type FileChangeKind } from "../../diff/fileEdits.js";
import { imagesOfToolCall } from "../transcript/turnImages.js";
import { agentBoard, attachSubagentSessions, type AgentBoard, type SubagentStatus } from "../transcript/board.js";
import { liveActivity, type LiveSubagents } from "../../store/subagents.js";
import type { SubagentData } from "@cadre/protocol";

/**
 * The panel width at and above which the card is pinned beside the text column by default.
 *
 * The one breakpoint of the card, and a design token (`docs/design-system.md`, "Shape and density").
 * Chosen so that the text column still has a comfortable measure with the card beside it: at
 * 1100px the scroll box keeps ~5% on the left and gives up {@link SUMMARY_CARD_RESERVE_REM} on the
 * right, which leaves a column of roughly 720px — wider than the composer's own comfortable line.
 * Below it, the card would squeeze the conversation to a strip, so it becomes a popover instead.
 */
export const SUMMARY_CARD_BREAKPOINT_PX = 1100;

/** The card's width, in rem. `w-72` in Tailwind's scale — the popover primitive's own width. */
export const SUMMARY_CARD_WIDTH_REM = 18;
/** Its inset from the panel's top-right corner, in rem (`top-3 right-3`). */
export const SUMMARY_CARD_INSET_REM = 0.75;
/** The gap between the text column and the card in wide mode, in rem. */
export const SUMMARY_CARD_GAP_REM = 1.5;
/** What the transcript's scroll box gives up on the right while the card is pinned beside it. */
export const SUMMARY_CARD_RESERVE_REM = SUMMARY_CARD_WIDTH_REM + SUMMARY_CARD_INSET_REM + SUMMARY_CARD_GAP_REM;

/** `wide`: pinned beside the text column. `narrow`: a popover over the transcript. */
export type SummaryCardMode = "wide" | "narrow";

/**
 * Which mode a panel is in. Wide needs the width **and** a panel to itself: in multi-panel mode
 * every pane is somebody's neighbour, and a card pinned open in each of them would put the same
 * chrome on screen once per pane. `visiblePanels` counts this one.
 *
 * And it needs something to summarise. A chat with no plan, no agents, no outputs and no servers
 * would otherwise give up a fifth of its column to a card saying so; until it has content its card
 * stays behind the toggle, and it pins itself (by default) the moment the agent starts work.
 */
export function summaryCardMode(width: number, visiblePanels: number, hasContent = true): SummaryCardMode {
  return hasContent && width >= SUMMARY_CARD_BREAKPOINT_PX && visiblePanels <= 1 ? "wide" : "narrow";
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
  readonly status: SubagentStatus;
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
 * The session's subagents, running ones first: the board's delegations (which know their status and
 * times), then any child in the roster no delegation accounts for. Pass a **session-wide** board
 * (`sessionBoard`) so a delegation that failed three turns ago still says it failed.
 *
 * A roster child with no row is **done**, by `joinSubagents`' reasoning: nothing reports a
 * subagent's liveness except the parent's spawn call, and a child no delegation in the loaded
 * transcript names was spawned before it (paged-out history) and has long since finished.
 *
 * The name is the delegation's own one-line description ("Write the migration") where there is one:
 * it is short and says what the agent was asked to do, where a child's derived title is usually the
 * first line of its whole brief. A roster child with no delegation has only its title.
 */
export function summarySubagents(
  board: AgentBoard,
  children: readonly SummaryChild[],
  live?: LiveSubagents,
): SummarySubagent[] {
  const rows = attachSubagentSessions(
    board.subagents,
    children.map((child) => ({ sessionId: child.session.sessionId, parentToolCallId: child.session.parentToolCallId })),
  );
  const out: SummarySubagent[] = [];
  const claimed = new Set<string>();
  for (const row of rows) {
    if (row.sessionId !== undefined) claimed.add(row.sessionId);
    // The adapter's live report, when there is one (#1034): the activity and token columns, and a
    // status that knows a background agent is still running after its spawn call returned.
    const report = live?.byCall.get(row.toolCallId);
    out.push({
      key: row.toolCallId,
      name: row.label,
      status: report === undefined ? row.status : boardStatus(report),
      sessionId: row.sessionId,
      startedAt: row.startedAt,
      // A background launch's result is not the agent's end: while the report says running, the
      // row has no end, so its elapsed reading keeps counting.
      endedAt: report?.status === "running" ? undefined : row.endedAt,
      ...(report === undefined ? {} : { activity: liveActivity(report), tokens: report.totalTokens }),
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

/** A live status in the board's words: a stop is a failure there, as a killed task is. */
function boardStatus(report: SubagentData): SubagentStatus {
  if (report.status === "running") return "running";
  if (report.status === "completed") return "done";
  return "failed";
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
