import type { MessageKey } from "../../i18n/index.js";

/**
 * Whether a typed branch name is one git will accept — the **client's** copy of the rule (#1138).
 *
 * `cadre_vcs::git::validate_ref` is the authority and the daemon runs it before git does; this exists
 * so a typo is answered under the field being typed in rather than after a round trip, and it is
 * written from git's own list of ref-name rules so the two cannot drift into disagreeing about, say,
 * a space or a `..`. The whole rule is offline: every clause below is decided by the characters
 * alone, which is why the field can be validated before the daemon is asked anything. The two things
 * it deliberately *cannot* decide are the ones that need the repository — whether the name already
 * exists, and whether it is ambiguous with a sha — and the daemon answers those with its own
 * sentence.
 *
 * Returns the reason as a **message key** rather than a boolean, so the field can say what is wrong
 * instead of only that something is. `undefined` means the name looks usable.
 *
 * The rules, from `git check-ref-format`:
 *
 * - not empty, and not `@` alone (which is shorthand for `HEAD`);
 * - no ASCII control characters, no space, and none of `~ ^ : ? * [ \`;
 * - no `..`, no `@{`, and no `/` at the start or end, no `//`;
 * - no component starting with `.`, and none ending with `.` or `.lock` — which covers the whole
 *   name's own trailing `.`/`.lock` as its last component;
 * - a leading `-` is refused by CADRE as well as by git, because git reads it as an option wherever
 *   it sits (`--upload-pack=…` is a command to run).
 */
export function refNameProblem(ref: string): MessageKey | undefined {
  if (ref.trim() === "") return "project.worktrees.refEmpty";
  if (ref.startsWith("-")) return "project.worktrees.refLeadingDash";
  if (ref.startsWith("/") || ref.endsWith("/") || ref.includes("//")) return "project.worktrees.refSlash";
  if (ref === "@" || ref.includes("..") || ref.includes("@{")) return "project.worktrees.refSyntax";
  /*
    Per **component**, not on the whole name: `release/.hidden` is refused and `release/1.2.3` is not,
    which is the distinction a single `startsWith(".")` on the whole string gets wrong.

    **The trailing case is the same rule**, not a second one: `v1.` and `v1.lock` end with a dot and a
    `.lock` *because their last component does*, so a whole-name check for those would be the
    component rule written twice and reporting a different reason for it. Measured against
    `git check-ref-format` on git 2.54 — `v1.`, `v1.lock`, `release/x.` and `release/x.lock` are all
    refused, and `v1.0` and `locked` are not.
  */
  if (ref.split("/").some((part) => part.startsWith(".") || part.endsWith(".") || part.endsWith(".lock"))) {
    return "project.worktrees.refDot";
  }
  // eslint-disable-next-line no-control-regex -- the control characters are exactly what is refused.
  if (/[\u0000-\u001f\u007f ~^:?*[\\]/.test(ref)) return "project.worktrees.refChars";
  return undefined;
}
