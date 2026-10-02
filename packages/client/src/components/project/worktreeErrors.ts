import type { MessageKey } from "../../i18n/index.js";

/**
 * Which sentence a failed worktree command deserves (#1138).
 *
 * The daemon reports these as `git worktree add failed: <stderr>` — `VcsError::Command`'s own
 * `{command} failed: {message}` shape with git's stderr glued on. Raw stderr is not an answer a form
 * can show: `fatal: a branch named 'x' already exists` is true, unhelpful, and leaves the reader with
 * no way to know that the fix is a different name in the field two inches above it. So the failures
 * a person can actually cause are recognised and answered with a sentence that says what to do, and
 * everything else is passed through **untouched** — an unrecognised git failure is one this code does
 * not understand, and paraphrasing it would be guessing.
 *
 * # Recognition is on git's own words, not on an exit code
 *
 * `git worktree add` answers an existing branch, a branch checked out elsewhere, an invalid name and
 * a dirty target all with exit 128, so the code carries no information at all. The fragments below
 * were measured against git 2.54:
 *
 * | what the user did | git says |
 * |---|---|
 * | a branch that exists | `fatal: a branch named 'x' already exists` |
 * | a branch in another worktree | `fatal: 'x' is already used by worktree at '/repo/wt'` |
 * | an unusable name | `fatal: 'a..b' is not a valid branch name` |
 * | a dirty checkout, removing | `fatal: '…' contains modified or untracked files, use --force to delete it` |
 *
 * The daemon adds two of its own that are not git's: the main-checkout refusal and the live-session
 * refusal, and both are already whole sentences — they are passed through, because replacing them
 * would mean the client deciding what the daemon meant.
 *
 * # The `kind` is separate from the message
 *
 * A caller needs to *branch* on some of these — "the name is taken" is worth showing under the field,
 * while "git is not installed" is a banner — and a caller that had to re-match the text would be a
 * second copy of the table above. So the classification and the sentence are one decision, returned
 * together.
 */
export type WorktreeFailure =
  /** The name collides with a branch that exists. Answer it under the field. */
  | { kind: "refTaken"; key: MessageKey; ref: string }
  /** The name is one git will not accept at all. Answer it under the field. */
  | { kind: "invalidRef"; key: MessageKey; ref: string }
  /** Anything else: the daemon's own sentence, shown as it arrived. */
  | { kind: "other"; message: string };

export function classifyWorktreeFailure(err: unknown, ref: string): WorktreeFailure {
  const message = err instanceof Error ? err.message : String(err);
  // **Checked first**, because git's message for this one contains "is already used by worktree" and
  // not "is not a valid branch name" — but a name git rejects can *also* be one that already exists
  // as a file on disk (measured), and "choose another name" is the useful sentence for either.
  if (/already used by worktree/.test(message)) {
    return { kind: "refTaken", key: "project.worktrees.refCheckedOut", ref };
  }
  if (/a branch named .* already exists/.test(message)) {
    return { kind: "refTaken", key: "project.worktrees.refTaken", ref };
  }
  if (/is not a valid branch name|invalid ref|check-ref-format/.test(message)) {
    // Said by the client rather than shown as git's hint: the field validates the name before sending,
    // so reaching here means the two rules disagree — worth telling the reader in words they can act
    // on, and worth the daemon being right about rather than this being a lie.
    return { kind: "invalidRef", key: "project.worktrees.invalidRef", ref };
  }
  return { kind: "other", message };
}
