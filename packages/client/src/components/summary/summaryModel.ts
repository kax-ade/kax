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
 * - **Outputs** are the files the agent wrote or edited, newest first, read off the tool calls.
 * - **Sources** are `transcript/mcp.ts`'s roster; nothing to derive here.
 */

import type { SessionEventMsg, SessionSummary } from "@cadre/protocol";
import { attachSubagentSessions, type AgentBoard, type SubagentStatus } from "../transcript/board.js";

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
 * Which mode a panel is in. Wide needs **both** the width and a panel to itself: in multi-panel
 * mode every pane is somebody's neighbour, and a card pinned open in each of them would put the
 * same chrome on screen once per pane. `visiblePanels` counts this one.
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
// Subagents
// ---------------------------------------------------------------------------------------------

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
 * The session's subagents, oldest first: the board's delegations (which know their status and
 * times), then any child in the roster no delegation accounts for.
 *
 * A roster child with no row is **done**, by `joinSubagents`' reasoning: nothing reports a
 * subagent's liveness except the parent's spawn call, and one no row of the current turn names was
 * spawned in an earlier turn and is history.
 *
 * The name is the delegation's own one-line description ("Write the migration") where there is one:
 * it is short and says what the agent was asked to do, where a child's derived title is usually the
 * first line of its whole brief. A roster child with no delegation has only its title.
 */
export function summarySubagents(board: AgentBoard, children: readonly SummaryChild[]): SummarySubagent[] {
  const rows = attachSubagentSessions(
    board.subagents,
    children.map((child) => ({ sessionId: child.session.sessionId, parentToolCallId: child.session.parentToolCallId })),
  );
  const out: SummarySubagent[] = [];
  const claimed = new Set<string>();
  for (const row of rows) {
    if (row.sessionId !== undefined) claimed.add(row.sessionId);
    out.push({
      key: row.toolCallId,
      name: row.label,
      status: row.status,
      sessionId: row.sessionId,
      startedAt: row.startedAt,
      endedAt: row.endedAt,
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
  return out.sort((a, b) => compareStamps(a.startedAt, b.startedAt));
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
  /** The path as the tool call wrote it. Resolving a relative one needs the session's cwd. */
  readonly path: string;
  /** The last path segment, for the row. */
  readonly name: string;
  /** Drawn and opened as an image rather than as text. */
  readonly image: boolean;
}

/** Claude's file-writing tools, and the input key that names the file. */
const FILE_TOOLS: Record<string, readonly string[]> = {
  Write: ["file_path"],
  Edit: ["file_path"],
  MultiEdit: ["file_path"],
  NotebookEdit: ["notebook_path", "file_path"],
};

/** Codex's patch tool. Its input is the patch text, whose headers name every file it touches. */
const PATCH_TOOL = "apply_patch";
const PATCH_HEADER = /^\*\*\* (Add|Update) File: (.+)$/u;
/** A rename lands the content under the new name; that is the file that now exists. */
const PATCH_MOVE = /^\*\*\* Move to: (.+)$/u;

const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|svg|bmp|avif|ico)$/iu;

/**
 * The files the agent wrote or edited, **newest first**, each once.
 *
 * A call counts only once its result has come back without an error: a call still in flight has
 * changed nothing yet, and a refused or failed one never did. Deleted files (`*** Delete File:`)
 * are not outputs — there is nothing left to open.
 *
 * Generated images that are not files the agent wrote (Codex's `image_generation`) are the chat
 * images work's to recognise (`transcript/turnImages.ts`, pending) and are not read here.
 */
export function sessionOutputs(events: readonly SessionEventMsg[]): SummaryOutput[] {
  const pending = new Map<string, string[]>();
  const order: string[] = [];
  for (const event of events) {
    const kind = event.event.kind;
    if (kind !== "tool_call" && kind !== "tool_result") continue;
    const data = dataOf(event);
    const id = idOf(data);
    if (id === undefined) continue;
    if (kind === "tool_call") {
      const paths = pathsOf(data);
      if (paths.length > 0) pending.set(id, paths);
      continue;
    }
    const paths = pending.get(id);
    if (paths === undefined) continue;
    pending.delete(id);
    if (data.isError === true) continue;
    for (const path of paths) {
      const at = order.indexOf(path);
      if (at !== -1) order.splice(at, 1);
      order.push(path);
    }
  }
  return order.reverse().map((path) => ({ path, name: basename(path), image: IMAGE_EXT.test(path) }));
}

function pathsOf(data: Record<string, unknown>): string[] {
  const name = typeof data.name === "string" ? data.name : "";
  const input = typeof data.input === "object" && data.input !== null ? (data.input as Record<string, unknown>) : undefined;
  const keys = FILE_TOOLS[name];
  if (keys !== undefined) {
    for (const key of keys) {
      const value = input?.[key];
      if (typeof value === "string" && value.trim() !== "") return [value.trim()];
    }
    return [];
  }
  if (name === PATCH_TOOL) {
    // `codex_tail` wraps the raw body as `{ input: "<patch>" }`; a JSON function call names it `patch`.
    const body = typeof input?.input === "string" ? input.input : typeof input?.patch === "string" ? input.patch : undefined;
    return body === undefined ? [] : patchPaths(body);
  }
  return [];
}

/** The files a Codex patch leaves behind: added and updated ones, under their new name if moved. */
export function patchPaths(patch: string): string[] {
  const out: string[] = [];
  let last: number | undefined;
  for (const line of patch.split(/\r?\n/u)) {
    const header = PATCH_HEADER.exec(line);
    if (header) {
      last = out.length;
      out.push(header[2]!.trim());
      continue;
    }
    const move = PATCH_MOVE.exec(line);
    // A `Move to:` belongs to the `Update File:` immediately above it.
    if (move && last !== undefined) out[last] = move[1]!.trim();
    else if (line.startsWith("*** ")) last = undefined;
  }
  return [...new Set(out.filter((path) => path !== ""))];
}

function basename(path: string): string {
  const parts = path.split(/[/\\]/u).filter((part) => part !== "");
  return parts.at(-1) ?? path;
}

function dataOf(event: SessionEventMsg): Record<string, unknown> {
  const data = event.event.data;
  return typeof data === "object" && data !== null ? (data as Record<string, unknown>) : {};
}

function idOf(data: Record<string, unknown>): string | undefined {
  const raw = data.toolCallId ?? data.id;
  return typeof raw === "string" && raw !== "" ? raw : undefined;
}
