/**
 * Turning the daemon's git answers into the shapes the rest of the view already draws (#1063).
 *
 * Pure, and no React and no store: the wire types in, the diff model's own types out, so the Review
 * tab can render a commit or a file's uncommitted changes with the *same* `DiffBlock` and
 * `DiffCounts` the agent's edits use. Two adapters, because the daemon answers two questions in two
 * shapes:
 *
 * - {@link repoSummary} normalises the branch block and drops a result that carries no repository.
 * - {@link changesToFileDiffs} / {@link commitDiffs} turn the `vcs.diff` answer into `FileDiff[]`,
 *   one entry per file, which is exactly what `ReviewView`'s file list iterates.
 *
 * The patch parser is `diff/fileEdits.ts`'s, not a second one: a `git diff` and an `Edit` tool call
 * produce the same unified format, and a second parser would be a second place for it to be wrong.
 */

import type {
  VcsChange,
  VcsChangeStatus,
  VcsCommit,
  VcsDiffFile,
  VcsDiffResultMsg,
  VcsRepoSummary,
  VcsSummaryResultMsg,
} from "@cadre/protocol";
import { parseUnifiedDiff, type FileChangeKind, type FileDiff, type ToolFileEdit } from "../../diff/fileEdits.js";

/** The daemon's answer, as the view needs it: `undefined` when there is no repository to show. */
export interface RepoView {
  readonly repoName: string;
  readonly root: string;
  readonly branch: string;
  readonly comparisonRefs?: readonly string[] | undefined;
  readonly comparisonBase?: string | undefined;
  readonly detachedSha?: string | undefined;
  readonly isWorktree: boolean;
  readonly mainRoot?: string | undefined;
  readonly upstream?: string | undefined;
  readonly ahead?: number | undefined;
  readonly behind?: number | undefined;
  readonly commits: readonly VcsCommit[];
  readonly commitsTruncated: boolean;
  /**
   * The commits this session made, as the daemon read them off the session's own transcript
   * (#1134). `undefined` when the daemon could not say - an older daemon, or a session with no
   * readable transcript - which is **not** the same as an empty list: empty means the session's
   * record was read and it committed nothing here.
   */
  readonly sessionCommits?: readonly VcsCommit[] | undefined;
  /** False when the transcript was not read to its start, so an early commit may be missing. */
  readonly sessionCommitsComplete: boolean;
  readonly changes: readonly VcsChange[];
  readonly changesTruncated: boolean;
}

/** The repository the session is working in, or `undefined` for "not a repo" and for an error. */
export function repoSummary(result: VcsSummaryResultMsg): RepoView | undefined {
  const repo: VcsRepoSummary | undefined = result.repo;
  if (repo === undefined) return undefined;
  return {
    repoName: repo.repoName,
    root: repo.root,
    branch: repo.branch,
    comparisonRefs: repo.comparisonRefs,
    comparisonBase: repo.comparisonBase,
    ...(repo.detachedSha === undefined ? {} : { detachedSha: repo.detachedSha }),
    isWorktree: repo.isWorktree,
    ...(repo.mainRoot === undefined ? {} : { mainRoot: repo.mainRoot }),
    ...(repo.upstream === undefined ? {} : { upstream: repo.upstream }),
    ...(repo.ahead === undefined ? {} : { ahead: repo.ahead }),
    ...(repo.behind === undefined ? {} : { behind: repo.behind }),
    commits: repo.commits,
    commitsTruncated: repo.commitsTruncated === true,
    ...(repo.sessionCommits === undefined ? {} : { sessionCommits: repo.sessionCommits }),
    // **`=== true`, not `!== false`.** The field is optional on the wire, so an old or minimal
    // daemon that sends `sessionCommits` without it would otherwise read as "the search was
    // exhaustive" - and an empty list would then claim the chat has never committed.
    sessionCommitsComplete: repo.sessionCommitsComplete === true,
    changes: repo.changes,
    changesTruncated: repo.changesTruncated === true,
  };
}

/**
 * The daemon's per-file status as the diff model's `FileChangeKind`.
 *
 * `untracked` and `conflicted` have no counterpart there — the model describes what a *tool call*
 * did, and neither happens to a file a tool wrote — so both read as `added`, which is what an
 * untracked file is to `git diff` (a whole new file) and what a conflicted file has that the viewer
 * can draw. The status itself is still shown on the row, from the wire value.
 */
function changeKind(status: VcsChangeStatus): FileChangeKind {
  switch (status) {
    case "deleted":
      return "deleted";
    case "renamed":
      return "renamed";
    case "added":
    case "untracked":
    case "conflicted":
      return "added";
    case "modified":
      return "modified";
  }
}

/**
 * One `vcs.diff` file as a `FileDiff`, reusing nothing but the parser.
 *
 * A `ToolFileEdit`'s `toolCallId` is the React key and the tool-call anchor elsewhere; here the
 * source is a git diff rather than a call, so both are synthesised from the path — stable, and
 * unique within the answer, which is all either is used for.
 */
function diffFileToFileDiff(file: VcsDiffFile): FileDiff {
  const edit: ToolFileEdit = {
    toolCallId: `git:${file.path}`,
    toolName: "git",
    path: file.path,
    ...(file.oldPath === undefined ? {} : { oldPath: file.oldPath }),
    change: changeKind(file.status),
    binary: file.binary === true,
    hunks: file.binary === true ? [] : parseUnifiedDiff(file.patch),
    stats: { added: file.added ?? 0, removed: file.removed ?? 0 },
    status: "applied",
  };
  return {
    path: file.path,
    ...(file.oldPath === undefined ? {} : { oldPath: file.oldPath }),
    change: edit.change,
    binary: edit.binary,
    rewritten: false,
    added: file.added ?? 0,
    removed: file.removed ?? 0,
    edits: [edit],
  };
}

/** Every file of a `vcs.diff` answer, ready for the Review file list. */
export function diffToFileDiffs(result: VcsDiffResultMsg): FileDiff[] {
  return result.files.map(diffFileToFileDiff);
}

/**
 * A changed file's own summary, from the `vcs.summary` list rather than from its diff.
 *
 * The list is already on screen when a row is clicked; the patch arrives afterwards. Building the
 * row from the list means the counts and the status are shown even if the diff is slow, refused or
 * truncated.
 */
export function changeToFileDiff(change: VcsChange): FileDiff {
  const edit: ToolFileEdit = {
    toolCallId: `git:${change.path}`,
    toolName: "git",
    path: change.path,
    ...(change.oldPath === undefined ? {} : { oldPath: change.oldPath }),
    change: changeKind(change.status),
    binary: change.binary === true,
    hunks: [],
    stats: { added: change.added ?? 0, removed: change.removed ?? 0 },
    status: "applied",
  };
  return {
    path: change.path,
    ...(change.oldPath === undefined ? {} : { oldPath: change.oldPath }),
    change: edit.change,
    binary: edit.binary,
    rewritten: false,
    added: change.added ?? 0,
    removed: change.removed ?? 0,
    edits: [edit],
  };
}

/** One row of the Issues section: an issue the forge confirmed, or a reference nobody checked. */
export type IssueRow =
  | { readonly kind: "issue"; readonly number: number; readonly title: string; readonly url: string; readonly state?: string | undefined }
  | { readonly kind: "reference"; readonly number: number };

/**
 * What the Issues section draws, from one `vcs.remote` answer (#1134).
 *
 * **One row per number, and a row never claims more than its source said.** When the forge
 * answered, only the numbers it confirmed as *issues* are rows - a referenced number that turned
 * out to be a pull request, or that the repository does not have, is dropped, because `#123` in a
 * commit subject names a PR as often as an issue. When the forge could not be asked, the numbers
 * are drawn as `reference` rows: they are facts about the commits and nothing more, and the
 * section says the forge was not asked.
 *
 * `unchecked` is that second case - the caller's cue for the note - and is never true alongside
 * confirmed issues.
 */
export function issueRows(remote: {
  readonly issues?: readonly { number: number; title: string; url: string; state?: string | undefined }[] | undefined;
  readonly referencedNumbers?: readonly number[] | undefined;
}): { rows: readonly IssueRow[]; unchecked: boolean } {
  if (remote.issues !== undefined) {
    const seen = new Set<number>();
    const rows: IssueRow[] = [];
    for (const issue of remote.issues) {
      if (seen.has(issue.number)) continue;
      seen.add(issue.number);
      rows.push({ kind: "issue", number: issue.number, title: issue.title, url: issue.url, ...(issue.state === undefined ? {} : { state: issue.state }) });
    }
    return { rows, unchecked: false };
  }
  const numbers = [...new Set(remote.referencedNumbers ?? [])];
  return { rows: numbers.map((number) => ({ kind: "reference", number })), unchecked: numbers.length > 0 };
}

/**
 * `url` when it is an absolute `http:`/`https:` URL, else `undefined`.
 *
 * The forge's `url` is a bare string on the wire, from a remote configured by whoever cloned the
 * repository, and it reaches `openExternal`. Parsed rather than prefix-matched: the question is
 * what the OS will do with it, and `protocol` is the answer.
 */
export function safeHttpUrl(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The three wire verb names for a targeted review, so the view that resolves a target and the view
 * that opens one cannot disagree about the spelling.
 *
 * `worktree:<path>` and `commit:<sha>` are **not** a scope of the session's edits — they are git
 * reads — but they name a diff in the same tab, which is what makes a commit or a changed file open
 * beside the chat rather than in some third surface.
 */
export const VCS_WORKTREE_PREFIX = "worktree:";
export const VCS_COMMIT_PREFIX = "commit:";

export function worktreeTarget(path: string): string {
  return `${VCS_WORKTREE_PREFIX}${path}`;
}

export function commitTarget(sha: string): string {
  return `${VCS_COMMIT_PREFIX}${sha}`;
}
