import { useSyncExternalStore } from "react";

/** A snapshot of the displayed command, including operations synthesized from a Codex batch. */
export interface CommandDetails {
  command: string;
  language: string;
  output: string;
  combinedOutput?: string;
  sharedOutput?: boolean;
  failed: boolean;
  exitCode?: number;
}

/**
 * What a session's Review tab is showing: which slice of the session's edits, and which file to
 * bring into view.
 *
 * Kept outside the tab's identity on purpose. A session has **one** Review tab
 * (`cadre-review:/<sessionId>`), the way Codex has one, and every way into it - the turn card's
 * Review button, a file row, a tool row's "Open diff" - retargets that tab rather than opening
 * another. So the tab's resource names only the session, and this map carries the rest.
 */
export type ReviewScope =
  /** The newest turn that edited anything. What a tab opened with no target shows. */
  | { kind: "last" }
  /** One turn, by the `toolCallId` of its first edit (see `TurnEdits.key`). */
  | { kind: "turn"; key: string }
  /** Every edit of the session. */
  | { kind: "session" }
  /** One tool call's edits. */
  | { kind: "tool"; toolCallId: string }
  /** One shell command, rendered in the same right-hand preview tab as file edits. */
  | { kind: "command"; details: CommandDetails }
  /**
   * A git diff rather than a slice of the session's edits (#1063): `worktree:<path>` for a file's
   * uncommitted changes, `commit:<sha>` for a commit.
   *
   * The one scope whose data does not come from the transcript, and it is still a scope rather than a
   * second tab type because it is a diff of *this session's* checkout opened in *this session's*
   * Review tab, by the same click that opens a turn's files. The view branches on `kind` once, where
   * it decides which source to read.
   */
  | { kind: "diff"; target: string };

export interface ReviewTarget {
  scope: ReviewScope;
  /** A file to scroll to, as `FileDiff.path` has it. */
  path?: string;
  /**
   * Bumped on every request, so asking for the same file twice scrolls to it twice: the second
   * click is a person who scrolled away and wants it back.
   */
  nonce: number;
}

const DEFAULT_TARGET: ReviewTarget = { scope: { kind: "last" }, nonce: 0 };

const targets = new Map<string, ReviewTarget>();
const listeners = new Set<() => void>();
let nonce = 0;

export function setReviewTarget(sessionId: string, target: Omit<ReviewTarget, "nonce">): void {
  targets.set(sessionId, { ...target, nonce: ++nonce });
  for (const listener of listeners) listener();
}

export function reviewTarget(sessionId: string): ReviewTarget {
  return targets.get(sessionId) ?? DEFAULT_TARGET;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useReviewTarget(sessionId: string): ReviewTarget {
  return useSyncExternalStore(
    subscribe,
    () => reviewTarget(sessionId),
    () => reviewTarget(sessionId),
  );
}

/** For tests. */
export function resetReviewTargets(): void {
  targets.clear();
  for (const listener of listeners) listener();
}
