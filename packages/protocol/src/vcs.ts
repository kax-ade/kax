import { z } from "./zod.js";
import { ProjectId, WorktreeId, MachineId, RequestId, SessionId, Timestamp } from "./primitives.js";

export const VcsIsolation = z.enum(["worktree", "workspace", "checkout", "clone", "none"]);
export type VcsIsolation = z.infer<typeof VcsIsolation>;

export const VcsCapabilities = z.object({
  isolation: VcsIsolation,
  branches: z.boolean(),
  aheadBehind: z.boolean(),
  merge: z.boolean(),
  fileStatus: z.boolean(),
  stage: z.boolean(),
  needsConnection: z.boolean(),
});
export type VcsCapabilities = z.infer<typeof VcsCapabilities>;

export const VcsDescriptor = z.object({
  kind: z.string(),                 // "git" | "perforce" | "none" | ...
  capabilities: VcsCapabilities,
  refKind: z.string(),              // UI label: "branch" | "stream"
  config: z.unknown().optional(),   // provider-defined (e.g. p4 connection)
});
export type VcsDescriptor = z.infer<typeof VcsDescriptor>;

export const VcsHealth = z.enum(["ok", "unreachable", "unauthenticated"]);
export type VcsHealth = z.infer<typeof VcsHealth>;

export const ProjectInfo = z.object({
  projectId: ProjectId,
  machineId: MachineId,
  name: z.string().min(1),
  path: z.string().min(1),
  vcs: VcsDescriptor,
  defaultRef: z.string().optional(),
  health: VcsHealth.default("ok"),
  /**
   * The project this folder is **filed under**, in the local workspace — absent for a folder that is
   * its own project, which is every folder until someone adds it to another (#914).
   *
   * A local project is a root folder plus every folder filed under it; the daemon's registry keeps
   * the tree one level deep and is the single writer of it, so "one folder, one project" holds here
   * the way the relay's unique index makes it hold in a shared workspace. Shared workspaces ignore
   * it: there an org project is the grouping.
   */
  parentProjectId: ProjectId.optional(),
});
export type ProjectInfo = z.infer<typeof ProjectInfo>;

export const WorktreeState = z.enum(["clean", "dirty", "conflict"]);
export type WorktreeState = z.infer<typeof WorktreeState>;

export const WorktreeStatus = z.object({
  state: WorktreeState,
  changedFiles: z.number().int().nonnegative(),
  ahead: z.number().int().nonnegative().optional(),
  behind: z.number().int().nonnegative().optional(),
  summary: z.string().optional(),
});
export type WorktreeStatus = z.infer<typeof WorktreeStatus>;

export const WorktreeInfo = z.object({
  worktreeId: WorktreeId,
  projectId: ProjectId,
  ref: z.string().min(1),
  path: z.string().min(1),
  isPrimary: z.boolean(),
  status: WorktreeStatus,
  /**
   * When a session last did anything in this checkout — **absent when no session ever has**.
   *
   * The daemon answers it by joining its worktree listing against its session roster and taking the
   * newest `modifiedAt` (`startedAt` for a session that has emitted nothing) of the sessions that
   * belong here. So it dates a *person's* work, not the directory: a build that rewrites `target/`
   * does not move it, and neither does listing the worktree again.
   *
   * Optional because the common case has no honest answer. Most worktrees have never had a session
   * in them, and the field used to be stamped with the daemon's clock at the moment the struct was
   * built — so every worktree always read "now", which is exactly the value a staleness or cleanup
   * heuristic must never be handed (#367). Omission says "nothing known"; a caller that wants a
   * fallback picks one deliberately rather than being lied to.
   *
   * **The relaxation is one-directional on the wire.** A new client reads an old daemon's value
   * fine, but an old *client* — one whose copy of this schema still requires the field — drops the
   * whole enclosing `worktree.list.result`, because `decodeDaemonEvent` is a `safeParse` and a
   * failure is a silent drop. That is the same skew every schema change here carries and the
   * handshake in `version.ts` is what governs it; `PROTOCOL_VERSION` is deliberately not bumped,
   * matching the twenty schema changes before this one while the protocol is 0.x and the daemon
   * ships bundled with the app.
   */
  lastActivityAt: Timestamp.optional(),
  /**
   * **The checkout's directory is gone**, while git still records the worktree — what
   * `git worktree list --porcelain` marks `prunable` (#1138).
   *
   * A directory deleted outside CADRE leaves exactly this behind, and it is not a live checkout:
   * nothing can run in it and its `status` is not a reading of anything (the daemon reports it
   * `clean` with zero files, because there are none). A client should draw it as missing and offer
   * only removal, which prunes git's record. Absent means present, so an older daemon's rows read
   * as they always did.
   */
  missing: z.boolean().optional(),
  /**
   * **Idle: removing this checkout loses nothing, and nobody is using it** (#1385). `true` only;
   * absent means "not idle" *or* "not judged", and a client must not tell those apart.
   *
   * The daemon sets it, on a `worktree.list` answer, when all of these hold at the moment it lists:
   *
   * - it is a linked worktree (never the main checkout) whose directory exists;
   * - every conversation that ran in it has ended: no live or occupied session, and no terminal
   *   panel, has its cwd inside it;
   * - nothing is uncommitted or untracked — **in its initialised submodules too**, recursively;
   * - no commit reachable from its `HEAD` is missing from both the project's default ref and every
   *   remote-tracking branch, and no commit in a submodule is missing from that submodule's remotes.
   *
   * A reading, not a promise: a client draws it as "can be discarded", and `worktree.remove` with
   * `onlyIfIdle` is what re-checks it at the moment of removal. A provider that cannot answer the
   * last two questions (Perforce, none) never reports it.
   */
  idle: z.boolean().optional(),
  /**
   * Roughly how many bytes the checkout's directory holds, ignored build output included. Only on a
   * `worktree.list{sizes: true}` answer, and only on an {@link idle} row: walking a tree is not
   * free, so it is measured for the rows a cleanup is about to offer and nowhere else (#1385).
   * Symbolic links are not followed; a hard-linked file is counted once per link.
   */
  diskBytes: z.number().int().nonnegative().optional(),
});
export type WorktreeInfo = z.infer<typeof WorktreeInfo>;

export const FileEntryStatus = z.enum([
  "modified", "added", "untracked", "deleted", "renamed", "conflicted", "clean",
  /**
   * Excluded from the VCS on purpose (a `.gitignore` rule, a P4 ignore). Only a provider that can
   * say so reports it; the edited-files card folds these into its "Other files" group, because a
   * build artefact an agent rewrote is not something to review.
   */
  "ignored",
]);
export type FileEntryStatus = z.infer<typeof FileEntryStatus>;

export const FileStatusEntry = z.object({
  path: z.string(),
  status: FileEntryStatus,
});
export type FileStatusEntry = z.infer<typeof FileStatusEntry>;

/**
 * `vcs.status`: every changed file under one checkout root, from whichever VCS status provider
 * answers for its kind -- a plugin (`cadre.vcsStatusProvider@1`), or the daemon's built-in git.
 *
 * Its own message rather than a field of `worktree.status` because a root need not be a registered
 * worktree: a project's main checkout, a folder a session runs in, a path on a remote machine.
 * Paths are relative to `root`, as `FileStatusEntry` always is.
 */
export const VcsStatusRequest = z.object({
  type: z.literal("vcs.status"),
  requestId: RequestId,
  machineId: MachineId,
  root: z.string().min(1),
  /** Ask for ignored files too. Off by default: a big checkout can ignore thousands. */
  ignored: z.boolean().optional(),
});
export type VcsStatusRequest = z.infer<typeof VcsStatusRequest>;

export const VcsStatusResult = z.object({
  type: z.literal("vcs.status.result"),
  requestId: RequestId,
  root: z.string().min(1),
  /** Which kind answered, as `ProjectInfo.vcs.kind` spells it (`git`, `perforce`, ...) or `none`. */
  kind: z.string(),
  /** `false` when no provider knows this root; `files` is then empty. */
  available: z.boolean(),
  files: z.array(FileStatusEntry),
  /** A provider that could not answer, with why: a missing `p4`, an unreachable server. */
  error: z.string().optional(),
});
export type VcsStatusResult = z.infer<typeof VcsStatusResult>;

/* ------------------------------------------------------------------ *
 * `vcs.summary`, `vcs.diff`, `vcs.remote` — a session's git info, read
 * ------------------------------------------------------------------ */

/**
 * # What these three are
 *
 * The desktop client renders a session's git context — which repository it is sitting in, what
 * branch, what is uncommitted, what the last commits were, what one change actually looks like, and
 * whether the remote has an open pull request for this branch. All of it is read on the machine the
 * session runs on, from the session's own cwd, and all three commands are addressed the same way:
 * a session id, and nothing else. The daemon derives the directory.
 *
 * That is the same decision `session.taskOutput` makes and for the same reason: a client that sends
 * a path can ask about any directory on the machine, while a client that sends a *session* can ask
 * about exactly the directories its sessions are in. The one exception is {@link VcsDiffCmd}'s
 * `target`, which does name a path — inside the session's own checkout, validated as described on
 * that field.
 *
 * # Authorization is the machine's, unchanged from #867
 *
 * There is no per-session read gate here and these commands do not add one. The rule is the one
 * every read on this surface already follows: **any machine role reads every session** — owner,
 * collaborator and observer alike — and a relay principal holding *no* role is refused. See
 * `crates/cadred/src/history.rs`'s header for why a second, per-session answer would only be a
 * second thing to disagree with the first. "Someone who can read the session can read its git
 * info" is therefore literally what is implemented, and nobody else can.
 *
 * # Additive, and silence is the older-daemon failure mode
 *
 * No `PROTOCOL_VERSION` bump, matching the twenty-odd schema changes before this one (`0.x`, daemon
 * shipped bundled with the app). A daemon that predates these drops what it cannot parse, so the
 * client's per-request deadline is what reports "this machine cannot show git info" — which is why
 * every reply carries its `error` as a field rather than being dropped.
 *
 * # Not-a-repo is an answer, not an error
 *
 * {@link VcsSummaryResult.notRepo} exists so a directory that is simply not in a git repository
 * reads as a fact about the session rather than as a failure — a session in `/tmp` is perfectly
 * healthy, and a client that renders an error banner for it is wrong. A `git` that ran *and failed*
 * inside a repository is the `error` field.
 */

/**
 * The largest file offset {@link VcsDiffCmd.fileOffset} accepts.
 *
 * A bound rather than a bare `nonnegative()` because the offset is a caller-supplied integer that
 * reaches a `skip` — an unbounded one is a number the daemon would have to iterate to, and no real
 * commit has anywhere near this many files (the largest public trees are in the low hundreds of
 * thousands). It exists to keep the field a *position* rather than a way to make the daemon count.
 */
export const VCS_DIFF_FILE_OFFSET_MAX = 1_000_000;

/** The wire spellings of {@link VcsDiffCmd.target}'s prefix — see that field for the grammar. */
export const VcsDiffTarget = z.enum(["worktree", "commit"]);
export type VcsDiffTarget = z.infer<typeof VcsDiffTarget>;

/**
 * Ceiling on one diff reply's patch budget, and the default when the caller names none.
 *
 * `vcs.diff` serves **two very different transports**, and the number that is right for one is
 * wrong for the other, so the caller declares which it wants:
 *
 * - the **desktop client** reads a diff to draw a file list and a patch viewer, over a relay frame
 *   that carries 1 MiB and a WebRTC path that chunks. 512 KiB is generous and the built-in Review
 *   tab renders it;
 * - a **plugin** reads one through the frame bridge, whose result bound is 64 KiB and is a hard
 *   refusal rather than a chunk (`PLUGIN_BRIDGE_MAX_PAYLOAD_BYTES`). A reply between the two is
 *   returned to the daemon, sent across the relay to the client, and then thrown away by the bridge
 *   — a full round trip for an answer that cannot be delivered.
 *
 * So the budget is a field rather than a constant, exactly as `session.history`'s `maxBytes` is
 * (`packages/protocol/src/history.ts`), and for the same reason: what a page may carry is the
 * caller's question, not the daemon's.
 */
export const VCS_DIFF_MAX_BYTES_MAX = 512 * 1024;
export const VCS_DIFF_MAX_BYTES_DEFAULT = 512 * 1024;

/**
 * What a plugin should ask for when it reads a diff through the frame bridge.
 *
 * # A heuristic, and it is stated as one rather than sold as a guarantee
 *
 * Two measurements disagree, and neither is the other's unit. This budget bounds the **raw UTF-8
 * bytes of the patches** the daemon assembles. The bridge bounds `JSON.stringify(result)` — the
 * whole serialised reply, in which every `"` inside a patch becomes `\"` and every newline becomes
 * `\n` (`pluginBridge.ts`, `jsonByteLength`). A patch of nothing but quotes or backslashes therefore
 * serialises to roughly **twice** its byte count before a single filename is added, so no constant
 * here can be a proof of delivery: 48 KiB is chosen to leave room for the ordinary case, not to
 * make the exceptional one impossible.
 *
 * # What to do when it is refused anyway
 *
 * The refusal is the bridge's generic failure, which tells the caller nothing about size — so a
 * plugin that gets one for a large diff should retry with a smaller budget rather than assume the
 * read failed. That is the recovery path, and it is why the number is a *default to start from*
 * rather than a limit that must be right the first time.
 */
export const VCS_DIFF_MAX_BYTES_BRIDGE = 48 * 1024;

export const VcsCommit = z.object({
  /** The full object name. */
  sha: z.string(),
  /** Git's own abbreviation, 7..12 characters — what a client shows. */
  shortSha: z.string(),
  subject: z.string(),
  author: z.string(),
  /** The committer date, ISO-8601. */
  at: Timestamp,
});
export type VcsCommit = z.infer<typeof VcsCommit>;

export const VcsChangeStatus = z.enum([
  "modified", "added", "deleted", "renamed", "untracked", "conflicted",
]);
export type VcsChangeStatus = z.infer<typeof VcsChangeStatus>;

export const VcsChange = z.object({
  path: z.string(),
  status: VcsChangeStatus,
  /** Only for a rename: the name the file had. */
  oldPath: z.string().optional(),
  /**
   * Line counts against `HEAD`, from `git diff --numstat` (worktree and index together).
   *
   * **Absent for a binary file and for an untracked one** — numstat prints `-` for the former and
   * has no row at all for the latter, and both mean "there is no number", which is not the same as
   * zero. A client that reads a missing count as `0` draws a wrong bar; one that omits it draws
   * nothing, which is right.
   */
  added: z.number().int().nonnegative().optional(),
  removed: z.number().int().nonnegative().optional(),
  binary: z.boolean().optional(),
});
export type VcsChange = z.infer<typeof VcsChange>;

export const VcsRepoSummary = z.object({
  /** The basename of the *main* checkout's root — the repository's name, not the worktree's. */
  repoName: z.string(),
  /** Absolute path of the checkout the session is actually in. */
  root: z.string(),
  /** `""` when `HEAD` is detached; see {@link detachedSha}. */
  branch: z.string(),
  /** Bounded local and remote refs available for read-only branch comparisons. */
  comparisonRefs: z.array(z.string()).max(300).optional(),
  comparisonBase: z.string().optional(),
  /** The abbreviated `HEAD` when the checkout is detached, and absent otherwise. */
  detachedSha: z.string().optional(),
  /** True when `root` is a **linked** worktree — a `git worktree add` checkout, not the main one. */
  isWorktree: z.boolean(),
  /** The main checkout's root, when {@link isWorktree}. */
  mainRoot: z.string().optional(),
  /** The full upstream ref (`origin/main`) when the branch tracks one. */
  upstream: z.string().optional(),
  /** Commits on this branch its upstream does not have. Absent with no upstream. */
  ahead: z.number().int().nonnegative().optional(),
  /** Commits on the upstream this branch does not have. Absent with no upstream. */
  behind: z.number().int().nonnegative().optional(),
  /** Newest first, capped by the daemon's `VCS_COMMIT_LIMIT`. */
  commits: z.array(VcsCommit),
  /** True when the cap cut commits off the end of {@link commits}. */
  commitsTruncated: z.boolean().optional(),
  /**
   * The commits on this branch that **this session made**, newest first (#1134).
   *
   * # How "made by this session" is decided
   *
   * From the session's own transcript, never from a clock. A commit is the session's when one of
   * its shell tool calls ran a history-writing `git` command (`commit`, `cherry-pick`, `revert`)
   * and that call's result carries git's own summary line, `[<branch> <sha>] <subject>` — the sha
   * the session created, printed by git into the session's record. Those shas are then looked up
   * in the branch's history (bounded by the daemon's `VCS_SESSION_HISTORY_DEPTH`), so a commit the
   * session made and later amended or rebased away is not shown.
   *
   * A time window was rejected: it would attribute every commit anyone made while the session was
   * open — a colleague's push, a hand-made commit in another terminal — and could not say which
   * were the session's.
   *
   * # What it cannot see
   *
   * A commit made outside the session's tools (by hand, by an IDE, by a script whose output does
   * not carry git's summary line), and a `git merge`, which prints no sha. Neither is attributed.
   *
   * **Absent** when the transcript could not be read at all — an older daemon, a vendor without
   * one — and a client then falls back to {@link commits} and says it is the branch's history.
   * **Empty** is an answer: the session's record was read and it made no commits here.
   */
  sessionCommits: z.array(VcsCommit).optional(),
  /**
   * The search for {@link sessionCommits} was **exhaustive** — the transcript was read to its start
   * *and* the branch's history was walked to its end.
   *
   * False means "there may be commits this session made that are not listed": a very long session
   * whose early transcript was not read, or a candidate sha outside the daemon's
   * `VCS_SESSION_HISTORY_DEPTH` window. **A client must not read an empty {@link sessionCommits}
   * as proof this session made none unless this is true** — with it false the honest sentence is
   * "none were found in what was read", not "this chat has not committed".
   */
  sessionCommitsComplete: z.boolean().optional(),
  /** Uncommitted changes, capped by the daemon's `VCS_CHANGE_LIMIT`. */
  changes: z.array(VcsChange),
  /** True when the cap cut changes off the end of {@link changes}. */
  changesTruncated: z.boolean().optional(),
});
export type VcsRepoSummary = z.infer<typeof VcsRepoSummary>;

export const VcsSummaryCmd = z.object({
  type: z.literal("vcs.summary"),
  requestId: RequestId,
  sessionId: SessionId,
});
export type VcsSummaryCmdMsg = z.infer<typeof VcsSummaryCmd>;

export const VcsSummaryResult = z.object({
  type: z.literal("vcs.summary.result"),
  requestId: RequestId,
  sessionId: SessionId,
  /** Absent means "nothing to say" — see {@link notRepo} and {@link error}. */
  repo: VcsRepoSummary.optional(),
  /**
   * The session's cwd is not inside a git working tree. An **answer**, not a failure: the daemon
   * ran `git rev-parse --is-inside-work-tree` and it said no, or the directory does not exist.
   */
  notRepo: z.boolean().optional(),
  /** The daemon refused the caller, or `git` ran and failed. */
  error: z.string().optional(),
});
export type VcsSummaryResultMsg = z.infer<typeof VcsSummaryResult>;

export const VcsDiffCmd = z.object({
  type: z.literal("vcs.diff"),
  requestId: RequestId,
  sessionId: SessionId,
  /**
   * `worktree:<path>` — that file's uncommitted changes, staged and unstaged, plus its whole
   * content when it is untracked. `commit:<sha>` — every file that commit touched.
   * `uncommitted:`, `unstaged:`, and `staged:` compare the whole checkout.
   * `branch:<base ref>:<head ref>` compares committed trees from their merge base.
   *
   * The path is relative to the session's checkout (`git status`'s spelling) and the sha is a
   * 7..40 character hex abbreviation. **Untrusted**: the daemon validates both before either
   * reaches `git`, and refuses a target beginning with `-` outright, because git reads a leading
   * dash as an option no matter where the argument sits (`--upload-pack=…` is a command to run).
   * Paths go after a `--` separator as well; the validation is what also closes revision syntax,
   * which `--` does not.
   */
  target: z.string().min(1),
  /**
   * Bytes of patch this reply may carry, across every file. Clamped to
   * {@link VCS_DIFF_MAX_BYTES_MAX}, and {@link VCS_DIFF_MAX_BYTES_DEFAULT} when absent.
   *
   * A caller that names one is choosing a transport, not tuning a preference — see
   * {@link VCS_DIFF_MAX_BYTES_MAX} for why the desktop client's answer and a plugin's are different
   * numbers. Absent means the default, so an older caller and a newer daemon still agree.
   */
  maxBytes: z.number().int().min(1).max(VCS_DIFF_MAX_BYTES_MAX).optional(),
  /**
   * Skip this many files before the reply starts — how a capped `commit:<sha>` is continued.
   *
   * A `worktree:<path>` names a single file, so an offset against one is ignored
   * rather than refused: the caller asked for a thing that exists, and the offset is not a wrong
   * path, only a field that does not apply.
   *
   * This is the continuation the {@link VcsDiffResult.truncated} doc used to promise without
   * providing. A caller that gets `truncated` back asks again with
   * `fileOffset: previous + files.length`, and stops when the offsets add up to
   * {@link VcsDiffResult.totalFiles}. Nothing is kept between the calls, so the two pages are
   * consistent only if the commit did not move — which it cannot, being immutable.
   */
  fileOffset: z.number().int().nonnegative().max(VCS_DIFF_FILE_OFFSET_MAX).optional(),
});
export type VcsDiffCmdMsg = z.infer<typeof VcsDiffCmd>;

export const VcsDiffFile = z.object({
  path: z.string(),
  status: VcsChangeStatus,
  /** Only for a rename: the name the file had. */
  oldPath: z.string().optional(),
  added: z.number().int().nonnegative().optional(),
  removed: z.number().int().nonnegative().optional(),
  binary: z.boolean().optional(),
  /**
   * The file's unified diff, verbatim — `git diff` output with its `diff --git`/`---`/`+++`
   * headers included. `""` for a binary file, whose content is not a patch.
   */
  patch: z.string(),
});
export type VcsDiffFile = z.infer<typeof VcsDiffFile>;

export const VcsDiffResult = z.object({
  type: z.literal("vcs.diff.result"),
  requestId: RequestId,
  sessionId: SessionId,
  /** Echoed back verbatim, so a client with several diffs open can tell whose reply this is. */
  target: z.string(),
  files: z.array(VcsDiffFile),
  /**
   * This reply does not carry everything the target has.
   *
   * Two different shortfalls share this flag, and {@link totalFiles} tells them apart:
   *
   * - **More files than the reply holds.** {@link files} is a window starting at the request's
   *   {@link VcsDiffCmd.fileOffset}, and asking again with `fileOffset + files.length` returns the
   *   next page. This is the continuation, and it works because a commit is immutable: the two
   *   pages describe the same tree even though the daemon kept nothing between the calls.
   * - **A patch larger than the byte budget.** The file's patch is a prefix and there is no
   *   offset *within* a patch, so asking again returns the same prefix. A caller with a larger
   *   transport asks for a larger budget; one without renders what it got. Nothing here can
   *   continue a single patch, and pretending otherwise would be the defect this doc used to have.
   */
  truncated: z.boolean().optional(),
  /**
   * How many files the target has, **before** the file cap and before {@link VcsDiffCmd.fileOffset}.
   *
   * The denominator: a caller pages until `fileOffset + files.length >= totalFiles`, and can say
   * "showing 50 of 51" meanwhile. Absent on an older daemon and on a failure reply — so a caller
   * that needs it must treat its absence as "unknown", not as zero, and fall back to paging until
   * a short page arrives.
   */
  totalFiles: z.number().int().nonnegative().optional(),
  /**
   * How many of {@link files} the byte budget **cut into or emptied**.
   *
   * Not "patchless files", which is what an earlier name and an earlier sentence claimed: the
   * budget cuts on a byte offset, so the file that crosses it keeps a **prefix** of its patch and
   * every file after it gets none. Both are counted, because both mean the same thing to a caller —
   * *this row's patch is incomplete* — and a count that included only the emptied ones would report
   * `0` for a single file that was cut in half, which is the case that most needs saying.
   *
   * So the honest reading is "this many rows have a patch you cannot trust as whole". The rows are
   * all still present with their path, status and line counts, so a caller renders the list and
   * marks these — which is also why the count is aggregate rather than a list of indices: a diff is
   * a display, and "which rows are short" is derivable from the patches themselves (`""` or a cut
   * tail) even though it is not derivable from this number alone.
   *
   * It is the count that distinguishes the two ways a reply is cut, which is why it exists:
   * {@link VcsDiffFile} rows **absent** past `VCS_DIFF_FILE_LIMIT` mean *more files exist* and the
   * caller should ask for a narrower commit; this count above zero means *the budget was too small*
   * and the caller should narrow the file. Both set {@link truncated}. Absent when bytes cut
   * nothing, which is the common case — and note that an older daemon omits it even when it did.
   */
  patchTruncatedFiles: z.number().int().nonnegative().optional(),
  error: z.string().optional(),
});
export type VcsDiffResultMsg = z.infer<typeof VcsDiffResult>;

export const VcsRemoteCmd = z.object({
  type: z.literal("vcs.remote"),
  requestId: RequestId,
  sessionId: SessionId,
});
export type VcsRemoteCmdMsg = z.infer<typeof VcsRemoteCmd>;

/**
 * A forge page's address, as `gh` reports a pull request's or an issue's: `http`/`https` only, and
 * length-capped. `z.string().url()` alone admits `javascript:`, `file:` and `data:`; this is the same
 * guard `PrData.url` (`events.ts`) puts on the other pull-request surface.
 */
const ForgeWebUrl = z.string().url().max(2048).regex(/^https?:\/\//);

export const VcsRemoteResult = z.object({
  type: z.literal("vcs.remote.result"),
  requestId: RequestId,
  sessionId: SessionId,
  /** The origin remote's URL, verbatim, when the repository has one. */
  remoteUrl: z.string().optional(),
  /** Parsed from {@link remoteUrl} when the host is GitHub, either spelling. */
  github: z
    .object({
      owner: z.string(),
      repo: z.string(),
    })
    .optional(),
  /**
   * Open pull requests on this repository whose head is the session's branch.
   *
   * Best-effort: present only when `gh` is installed *and* authenticated. Absent is not an error —
   * see {@link unavailable}, and the client hides the section.
   */
  prs: z
    .array(
      z.object({
        number: z.number().int(),
        title: z.string(),
        branch: z.string().optional(),
        /**
         * A web address and only that, because a client turns it into a link (#1103) — checked
         * here so every consumer gets it rather than each re-checking the scheme. The daemon drops
         * a row whose `gh` answer is anything else, so one odd row does not fail the whole reply.
         */
        url: ForgeWebUrl,
      }),
    )
    .optional(),
  /**
   * The issues this branch's recent commits **reference** — the `#123` numbers their subjects
   * carry — as `gh` resolves them.
   *
   * # Why the references come from the commits and not from anywhere else
   *
   * A commit subject is a statement about *this repository's history*, made by whoever wrote it; a
   * `#123` in a chat message is a mention that may name any repository and any forge. So the
   * subjects are the only place a reference can be read without guessing which repository it is
   * about, and they are what this field is derived from.
   *
   * # What a reference is not
   *
   * **A referenced number is not an issue.** `#123` in a subject names a pull request as often as
   * an issue — GitHub's own autolink cannot tell them apart either — so a number is only promoted
   * to a row when the forge says it is an issue. Where the forge could not be asked,
   * {@link referencedNumbers} carries the numbers alone and {@link issuesUnavailable} says why, and
   * a client shows them as what they are: references nobody has checked.
   *
   * Absent when the branch has no recent commits, or none of their subjects carries a reference.
   */
  issues: z
    .array(
      z.object({
        number: z.number().int(),
        title: z.string(),
        /** A web address, checked for the reason the pull requests' `url` gives. */
        url: ForgeWebUrl,
        /**
         * `OPEN` / `CLOSED`, as the forge spells it. Absent when the forge answered without a
         * state — a client then says nothing about it rather than guessing.
         */
        state: z.string().optional(),
      }),
    )
    .optional(),
  /**
   * The distinct `#N` references the branch's recent commit subjects carry, in the order the
   * daemon first met them reading newest commit first, and capped by the daemon's
   * `VCS_ISSUE_REF_LIMIT`.
   *
   * **Present whether or not the forge answered**, and it is what a client draws when
   * {@link issues} is absent: the numbers are facts about the commits, and stating them as
   * references claims nothing about whether they exist. A cross-repository `owner/repo#N` is not
   * one of them: it names another repository, and this field is about this one.
   */
  referencedNumbers: z.array(z.number().int().positive()).optional(),
  /**
   * The forge could not be asked about {@link referencedNumbers} — `gh` absent, unauthenticated,
   * or failed. **Not** the same as {@link unavailable}, which is about the pull requests: a forge
   * can answer one question and not the other only if it is a bug, but they are separate reads and
   * a client that shows unreferenced numbers needs to know *this* one failed.
   */
  issuesUnavailable: z.string().optional(),
  /** `gh` is absent, unauthenticated, or the call failed or timed out. Not an error. */
  unavailable: z.string().optional(),
  /**
   * The daemon refused the caller, or `git` ran and failed. Distinct from {@link unavailable},
   * which describes a working repository whose *forge* could not be asked.
   */
  error: z.string().optional(),
});
export type VcsRemoteResultMsg = z.infer<typeof VcsRemoteResult>;
