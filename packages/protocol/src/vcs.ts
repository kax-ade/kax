import { z } from "zod";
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
});
export type WorktreeInfo = z.infer<typeof WorktreeInfo>;

export const FileEntryStatus = z.enum([
  "modified", "added", "untracked", "deleted", "renamed", "conflicted", "clean",
]);
export type FileEntryStatus = z.infer<typeof FileEntryStatus>;

export const FileStatusEntry = z.object({
  path: z.string(),
  status: FileEntryStatus,
});
export type FileStatusEntry = z.infer<typeof FileStatusEntry>;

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
 * What one plugin-bridge reply can carry, and therefore what a plugin should ask for.
 *
 * Below the bridge's own bound on purpose rather than equal to it: the bound is measured on the
 * **whole envelope**, which includes the `requestId`, the session id, the echoed `target` and every
 * file's metadata around its patch. A request that asked for exactly the bridge's limit would still
 * be refused for the JSON wrapping the patches, which is a failure the caller cannot see coming.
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
   * The file cap or the patch-byte cap cut this reply short.
   *
   * `true` means **there is more to read**, and a caller that wants it must ask again for a narrower
   * target — one file, or another commit. That is the pagination contract, and it is deliberately
   * not a cursor: a diff is addressed by `target`, so the caller narrows the question rather than
   * resuming a stream, and the daemon keeps no state between the two calls.
   */
  truncated: z.boolean().optional(),
  /**
   * How many of {@link files} have **no patch** because the byte budget ran out.
   *
   * Named `patchOmittedFiles` and not `omittedFiles` deliberately: the files themselves are all
   * still in the array with their path, status and line counts, and only their patch is gone — so
   * "omitted files" would read as "files missing from `files`", which is the opposite of what
   * happens. A caller can render the full file list and mark this many as "patch not loaded".
   *
   * It is the count that distinguishes the two ways a reply gets cut, which is why it exists at all:
   * {@link VcsDiffFile} rows absent past `VCS_DIFF_FILE_LIMIT` mean *more files exist* and the
   * caller should narrow the commit; this many patchless rows mean *the budget was too small* and
   * the caller should narrow the file — ask again with a bigger budget, or one file at a time.
   * Both set {@link truncated}. Absent when the bytes cut nothing, which is the common case.
   */
  patchOmittedFiles: z.number().int().nonnegative().optional(),
  error: z.string().optional(),
});
export type VcsDiffResultMsg = z.infer<typeof VcsDiffResult>;

export const VcsRemoteCmd = z.object({
  type: z.literal("vcs.remote"),
  requestId: RequestId,
  sessionId: SessionId,
});
export type VcsRemoteCmdMsg = z.infer<typeof VcsRemoteCmd>;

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
        url: z.string(),
      }),
    )
    .optional(),
  /** `gh` is absent, unauthenticated, or the call failed or timed out. Not an error. */
  unavailable: z.string().optional(),
  /**
   * The daemon refused the caller, or `git` ran and failed. Distinct from {@link unavailable},
   * which describes a working repository whose *forge* could not be asked.
   */
  error: z.string().optional(),
});
export type VcsRemoteResultMsg = z.infer<typeof VcsRemoteResult>;
