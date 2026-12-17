import { SessionContextResult } from "./context-controls.js";
import { ReplyCommandState, ReplyCommandError } from "./reply-command.js";
import { MachineProviderAccountsResult } from "./provider-accounts.js";
import { z } from "./zod.js";
import { SessionId, SessionPeerMode, MachineId, Timestamp, Vendor, UserId, DisplayName, RequestId, ClientMsgId, QueuedMessageId, Role, ProjectId, WorktreeId, ConversationId, WorkspaceTrustMode } from "./primitives.js";
import { MachineCapabilitiesField, MachineModel, MachineModelDefaultsField, MachineModelHarvestField, MachineModelVersionsField, MachineModelsField, MachineProvider, MachineProviderVersionsField, ModeRefusalReason, PermissionMode, SessionMode, VendorUnavailable } from "./binding.js";
import { EventKind } from "./event-kind.js";
import { type OpenEnum, openEnum } from "./open-enum.js";
import { MentionRef } from "./mentions.js";
import { PathStyleField } from "./paths.js";
import { PtyActivity, PtyOutput, PtySnapshot } from "./pty.js";
import {
  ShellActivity, ShellClosed, ShellError, ShellListResult, ShellOpened, ShellOutput, ShellSnapshot,
  ShellWriter,
} from "./shell.js";
import { BinaryEnvelope } from "./binary.js";
import {
  FsDeleteResult, FsListDirResult, FsMkdirResult, FsOpenNativeResult, FsReadFileResult, FsRenameResult,
  FsRootsResult, FsStatResult, FsWriteFileResult,
} from "./fs.js";
import { SessionSearchResult } from "./search.js";
import { SessionHistoryResult } from "./history.js";
import { SessionRoundsResult } from "./round-history.js";
import { SessionBranchExportResult, SessionBranchOrigin } from "./branch.js";
import { SessionRewindResult } from "./rewind.js";
import { SessionTaskOutputResult } from "./task-output.js";
import { MachinePluginsConfigResult, MachinePluginsResult, PluginContributionId, PluginError, PluginEvent, PluginId, PluginResult } from "./plugins.js";
import { MachineNodeResult } from "./node-runtime.js";
import { MachineComputerUseResult } from "./computer-use.js";
import { MachineEnvironmentFixResult, MachineEnvironmentResult } from "./environment.js";
import { MachineCodexDaemonResult } from "./codex-daemon.js";
import { MachineProviderCliOutput, MachineProviderCliPlan, MachineProviderCliUpdated } from "./provider-cli.js";
import { MachinePromptEnhancementResult, PromptEnhanceResult } from "./prompt-enhance.js";
import {
  FileStatusEntry, ProjectInfo, VcsDiffResult, VcsRemoteResult, VcsStatusResult, VcsSummaryResult,
  WorktreeInfo, WorktreeStatus,
} from "./vcs.js";

/**
 * The event vocabulary now lives in `event-kind.js`, and is re-exported here so that every
 * importer of this module keeps working. It moved because `search.ts` needs it too, and
 * `SessionSearchResult` is a member of {@link DaemonEvent} — see that file's header for why
 * the resulting cycle would have failed at import time rather than at type-check time.
 */
export { EventKind };

/**
 * The `seq` of an event that does not belong to the session's ordered stream.
 *
 * Per-connection refusals ("observer role is read-only", "unknown session") are answers to a
 * *command*, not entries in the transcript: they never enter the replay ring, they are never
 * archived, and no two of them are ordered relative to each other. Stamping them 0 — which is what
 * the daemon did before this existed — put them at the position of the session's very first event,
 * so a refusal rendered next to the spawn banner instead of after the send it refused, and two of
 * them collided on one (seq, kind) pair so only the first was ever shown.
 *
 * A negative sentinel says "outside the stream" in a way no real event can claim, since
 * {@link Session} numbers from 0 upwards. A renderer must therefore keep these in arrival order and
 * place them **last**, rather than sorting them by `seq` with everything else.
 */
export const OUT_OF_BAND_SEQ = -1;

export const SessionEvent = z.object({
  type: z.literal("session.event"),
  sessionId: SessionId,
  /**
   * Position in the session's ordered event stream, from 0 — except for {@link OUT_OF_BAND_SEQ},
   * which marks an event that has no position at all. Hence `min(-1)` rather than `nonnegative()`.
   */
  seq: z.number().int().min(OUT_OF_BAND_SEQ),
  ts: Timestamp,
  /** True when ts came from the vendor record, not from the daemon reading the record. */
  vendorTimestamp: z.boolean().optional(),
  event: z.object({
    kind: EventKind,
    data: z.unknown().optional(),
  }),
  /**
   * The command this event answers, when it answers one — set today only on a spawn refusal, whose
   * {@link SessionSpawn} carried a `requestId`.
   *
   * On the envelope rather than inside `event.data` because it describes the *delivery* and not the
   * conversation: it is correlation metadata, it only ever appears on an {@link OUT_OF_BAND_SEQ}
   * event, and it must never reach the archive or a replay as though it were part of the log.
   *
   * This is the only thing that makes a pre-session refusal attributable. `sessionId` cannot be:
   * `kaxd` mints one for the refusal and never registers it, so the id names nothing the caller
   * has ever heard of, and on a broadcast channel it is indistinguishable from another client's
   * failed spawn.
   */
  requestId: RequestId.optional(),
});
export type SessionEventMsg = z.infer<typeof SessionEvent>;

/**
 * The `data` of a `session.event` whose kind is `error`.
 *
 * **Now a zod schema, and the change is the point.** It was a bare TypeScript interface because
 * `SessionEvent.event.data` is `z.unknown()` and narrowing `denied` to a closed enum would have
 * rejected a payload some adapter already emits. That reasoning was right about the hazard and
 * wrong about the fix: the shape it produced is invisible to every non-TypeScript peer and to the
 * emitted artifact, so the daemon and the client agreed by convention and nothing checked them.
 * With {@link openEnum} the tolerance is in the parser instead — `denied` accepts a reason this
 * build has never heard of and hands it back verbatim — so the schema can exist without the
 * rejection it was avoiding.
 *
 * `denied` is the same idea as `FsError.denied` (`fs.ts`): a **refusal** carries a machine-readable
 * reason beside the sentence, so a surface can decide how to render it without matching on English.
 * Absent means the daemon did not classify it — a failure, or an older daemon — and a reader must
 * fall back to `message`, never treat the absence as a reason of its own. An unrecognised value
 * reads as "refused, reason unspecified". {@link ModeRefusalReason} is the one set of values in use
 * today, and is the open enum this field carries.
 */
export const SessionErrorData = z.object({
  message: z.string(),
  denied: ModeRefusalReason.optional(),
  /**
   * Why a `session.takeover` that had to stop a process did not. Absent for every other refusal.
   *
   * - **stopFailed** - the process was identified and would not stop gracefully (on Windows it
   *   cannot be asked at all). A take-over with `kill` can end it.
   * - **stopInProgress** - another take-over of this session is already stopping it; only one runs
   *   at a time.
   *
   * Open, like `denied`: an unknown value reads as "refused, reason unspecified".
   */
  takeover: openEnum(["stopFailed", "stopInProgress"] as const).optional(),
});
export type SessionErrorData = z.infer<typeof SessionErrorData>;

export const SessionStatus = z.enum(["running", "ended", "error"]);
export type SessionStatus = z.infer<typeof SessionStatus>;

/**
 * What is executing a conversation **now** — the axis that replaced `SessionClass`.
 *
 * `SessionClass` recorded who *started* a session, which is a historical fact that never changes,
 * while every consumer of it was really asking who controls it. So a corpse of a KAX-spawned
 * session read `app-managed` and looked writable, and a session started in a terminal read
 * `human-started` forever and was read-only forever.
 *
 * This is P1's conversation/binding split applied to discovery: a conversation is durable and owns
 * the transcript, a binding is what currently executes it.
 *
 * - **dead** — the conversation exists; nothing is executing it. Writing to it *awakens* it: the
 *   daemon resumes it in place, at the same id, appending to the same transcript. Never a fork.
 * - **alive** — a binding **this daemon** owns is executing it. Chat with it, switch its view,
 *   rebind it. Somebody else may be holding the keyboard — that is the *lease* (see {@link Turn}),
 *   deliberately not a state: it is a property of *(viewer, session)* and changes per viewer, where
 *   a state is a property of the session and is authored once by the daemon that owns it.
 * - **occupied** — a process KAX does not manage is executing it: somebody's own `claude` in a
 *   terminal. Read it; take over to change that, which **stops that process** first.
 *
 * **`dead` is a default, not a conclusion**, and that is the whole safety argument. No probe is
 * complete: a process in another config root, another user, WSL, a container or a machine sharing
 * the directory is invisible to every signal either vendor publishes. A conversation nothing can be
 * *seen* running reads `dead` and is awakenable, and the thing that protects the transcript is not
 * the probe but divergence detection (§6) — KAX owns the PTY, so a record it did not cause means
 * a second writer exists, whatever the state said.
 *
 * Derived, never stored: a daemon recomputes it from its own bindings plus the vendor's live-session
 * registry every time it publishes a summary. Read-only is a *consequence* of `occupied` and not a
 * category of its own.
 *
 * **Named `occupied` rather than `controlled`** because "controlled" still makes a reader ask *by
 * what?*, and because this codebase already spends the verb "hold" on the lease (`Turn.holder`,
 * "Alice holds the keyboard") — reusing it here is the one reliable way to rebuild the confusion
 * this enum exists to remove. It maps 1:1 onto the design document's `controlled`.
 */
export const SessionState = z.enum(["dead", "alive", "occupied"]);
export type SessionState = z.infer<typeof SessionState>;

/**
 * What occupies a session. Present **only** when a signal was positively found.
 *
 * Two kinds, and the split is a measured fact rather than a degree of confidence: one signal names
 * a process and one does not, and only the first can support "take over will stop pid N".
 *
 * - **`process`** — a named CLI on this machine. `pid`/`cwd` are here so the warning can say
 *   *which* process, and so take-over can stop that one and verify it stopped.
 * - **`unnamed`** — **found, and carrying no pid**. Codex's `~/.codex/thread-writer-locks` entry
 *   (measured: created when a thread starts being written, removed when it stops) proves something
 *   holds the thread; Codex's own command lines carry no thread id either, so nothing can supply
 *   the missing name. Take-over therefore **refuses to stop it** rather than killing a process
 *   picked by vendor name, which could be any of the user's other sessions.
 *
 * **There is no `unknown` kind, and its absence is a deliberate reversal.** The design originally
 * had no-signal read as `occupied`, on the rule that unknown takes the cautious branch. That was
 * the wrong trade: being wrong toward `occupied` blocks a legitimate user *with no recourse*, while
 * being wrong toward `dead` risks a second writer — a hazard §6's divergence detection already
 * watches for, that a user can trivially cause anyway by opening their own terminal, and that no
 * lock either vendor honours could have prevented. So **no signal is `dead`**, which stays a
 * *default* rather than a conclusion. See {@link SessionState}.
 */
export const SessionOccupant = z.object({
  kind: z.enum(["process", "unnamed"]),
  pid: z.number().int().positive().optional(),
  /**
   * The vendor's own start-time token for `pid`, when it publishes one.
   *
   * **Opaque, and compared only against itself.** Measured on Claude 2.1.217/2.1.218: 8 of 23
   * registry entries carried it, and the measured value `639218045301252010` is neither a FILETIME
   * (which would put it in the year 3626) nor a unix epoch in any unit. Its units are undocumented
   * and drift between CLI versions, so comparing it against anything the OS reports would be
   * guessing dressed as verification. Two reads of *this* value, before and after a stop, are what
   * it is good for; pid reuse by an unrelated process is caught by a separate OS-read token.
   */
  procStart: z.string().optional(),
  cwd: z.string().optional(),
  /**
   * The executable behind `pid`, as the OS names it — `claude.exe`, `codex`, `node` — read at the
   * moment the occupant was observed. So the warning can say *what* is running the conversation and
   * not only its number: "process 152036" tells a person nothing they can act on, "claude.exe
   * (152036)" tells them which window to look for. Absent when the OS would not say (a pid that
   * exited between the registry read and the query, or a platform with no reader), which is the
   * honest gap rather than a guess from the vendor name.
   */
  processName: z.string().optional(),
  /** Free text for a UI to show verbatim when it has nothing better; never parsed. */
  detail: z.string().optional(),
}).refine(
  // The two kinds are not degrees of confidence, they are different obligations: `process` is what
  // licenses "take-over will stop pid N", `unnamed` is what forbids it. A row carrying both a
  // `kind` and a contradicting `pid` would let a client promise something the daemon will refuse,
  // or hide a pid the daemon is about to act on — so the shape is rejected at the edge instead.
  (o) => (o.kind === "process") === (o.pid !== undefined),
  { message: "a `process` occupant must carry a pid, and an `unnamed` one must not" },
);
export type SessionOccupant = z.infer<typeof SessionOccupant>;

/**
 * Map a pre-`state` daemon's `class` onto a state (design §8).
 *
 * The mapping is the honest test of the model: `human-started` → occupied if live else `dead`;
 * `app-managed` → `alive` if its process runs else `dead`. A legacy peer publishes no liveness of
 * its own, so `status` — the only liveness it does report — stands in for "its process runs".
 */
export function stateFromLegacyClass(
  sessionClass: "app-managed" | "human-started" | undefined,
  status: SessionStatus | undefined,
): SessionState {
  const running = status === "running";
  if (sessionClass === "human-started") return running ? "occupied" : "dead";
  return running ? "alive" : "dead";
}

/** Fill `state` from a legacy `class` when a peer sent only the latter, and drop `class`. */
function withDerivedState(value: unknown): unknown {
  if (typeof value !== "object" || value === null) return value;
  const row = value as Record<string, unknown>;
  if (row.state !== undefined || row.class === undefined) return value;
  const { class: legacy, ...rest } = row;
  return {
    ...rest,
    state: stateFromLegacyClass(
      legacy === "human-started" || legacy === "app-managed" ? legacy : undefined,
      SessionStatus.safeParse(row.status).data,
    ),
  };
}

/**
 * What started a session: the program a person (or a script) used to begin the conversation.
 *
 * Derived from the vendor's own transcript metadata, never guessed from the path:
 *
 * | value | Claude Code (`entrypoint`) | Codex (`session_meta`) | Antigravity (`antigravity-cli` / `antigravity`) |
 * |---|---|---|---|
 * | `kax` | `sdk-rs` — KAX's own SDK host | `originator: "kax"` | KAX-spawned ACP session |
 * | `claude-cli` | `cli` — the interactive terminal UI | — | — |
 * | `claude-desktop` | `claude-desktop`, `claude-vscode`, … — an app or IDE host | — | — |
 * | `claude-sdk` | `sdk-cli` (`claude -p`, stream-json hosts), `sdk-ts`, `sdk-py` | — | — |
 * | `codex-cli` | — | `source: "cli"` (the TUI) | — |
 * | `codex-desktop` | — | `source: "vscode"` (app-server: the desktop app and IDEs) | — |
 * | `codex-exec` | — | `source: "exec"` / `"mcp"` (`codex exec`, Codex as an MCP server) | — |
 * | `gemini-cli` | — | — | `antigravity-cli` interactive TUI (root conversation recorded in `history.jsonl`) |
 * | `gemini-desktop` | — | — | Antigravity IDE (`~/.gemini/antigravity`) |
 * | `gemini-headless` | — | — | `antigravity-cli` non-interactive (`agy -p`, external `agy acp`; root absent from `history.jsonl`) |
 * | `other` | a value not listed above | a value not listed above | a value not listed above |
 *
 * No metadata at all is **no field**, not `other`: `other` says "it said something this daemon does
 * not recognise" and carries the word in `spawnSourceDetail`. (Not spelled `unknown`, because the
 * generated Rust reserves that name for the open enum's own catch-all arm.)
 *
 * A session KAX itself started is `kax` from the moment it is spawned. Open, because vendors add
 * entry points faster than this list grows, and a newer daemon's answer is still worth rendering.
 */
export const SessionSpawnSource = openEnum([
  "kax",
  "claude-cli",
  "claude-desktop",
  "claude-sdk",
  "codex-cli",
  "codex-desktop",
  "codex-exec",
  "gemini-cli",
  "gemini-desktop",
  "gemini-headless",
  "other",
]);
export type SessionSpawnSource = z.infer<typeof SessionSpawnSource>;

export const SessionCleanupThreat = z.object({
  /** Days until the vendor's retention sweep is entitled to delete this transcript. Never negative. */
  daysLeft: z.number().nonnegative(),
});
export type SessionCleanupThreatMsg = z.infer<typeof SessionCleanupThreat>;

export const SessionSummary = z.preprocess(withDerivedState, z.object({
  sessionId: SessionId,
  machineId: MachineId,
  vendor: Vendor,
  cwd: z.string(),
  /**
   * What to call this conversation: the resolved display name, with every tier already applied.
   *
   * The daemon resolves it, so a client renders `name` and nothing else. In order: a name a person
   * typed ({@link SessionRename}, remembered across restarts), then {@link SessionSummary.title},
   * then the folder — or, for a spawn, whatever the spawn asked to call it.
   *
   * A rename writes *this* field and only this one, which is why the tier beneath it is carried
   * separately: clearing a name has to be able to fall back down the chain, and it cannot if the
   * derived title was folded in and forgotten.
   */
  name: z.string().default(""),
  /**
   * What the conversation is *about*, derived from its own content — never a name a person chose and
   * never the folder.
   *
   * Two sources, in the daemon's order of preference: the vendor's own title where the vendor records
   * one (Claude Code writes an `ai-title` record and rewrites it as the conversation evolves; Codex
   * writes nothing of the kind, so its tier is empty by construction), else the first thing the human
   * said in it. Whitespace-collapsed and capped in code points, so it is one line and bounded.
   *
   * `undefined` means "nothing derived": a daemon older than this field, a conversation KAX spawned
   * that nobody has spoken in yet, or a transcript with neither a vendor title nor a human turn inside
   * the read budget. It is deliberately *not* the empty string — a blank title would beat the folder
   * fallback beneath it.
   *
   * It arrives **behind the roster**, not with it. Deriving one costs a read of the transcript, and
   * the daemon's boot deliberately awaits only the most recent handful of conversations
   * (`initialAdopt`), so a row is listed first and titled a moment later. A client must therefore
   * treat a `session.lifecycle` that changes nothing but this as a real update rather than a
   * duplicate.
   */
  title: z.string().min(1).optional(),
  /**
   * The daemon has **not yet decided** what this conversation is about.
   *
   * `title` alone cannot say this, and the difference is the whole reason this field exists.
   * `undefined` there covers two states a reader must not confuse: a title that has not been derived
   * *yet*, and a transcript that was read and turned out to have nothing to derive from. The first is
   * a moment; the second is permanent.
   *
   * A client that wants to avoid showing a row named after its folder — which is what
   * `name` falls back to, and which flashes for as long as the derivation takes — should hide the row
   * while this is `true` and show it however it is named once this is gone. **Hiding on
   * `title === undefined` instead would hide the untitleable rows for ever**, which is the failure
   * mode this field is shaped to prevent: every conversation that starts `true` is guaranteed to stop
   * being `true`, whether or not a title was found.
   *
   * Only ever set on a conversation *discovery* found. A conversation KAX spawned is named by the
   * person who spawned it, so there is no derivation to wait for and no flash to avoid.
   *
   * `undefined` rather than `false` when settled, so the field costs nothing on the wire for the
   * overwhelming majority of rows and an older daemon that never sets it reads as "nothing pending" —
   * which is exactly how it behaved.
   */
  titlePending: z.boolean().optional(),
  /**
   * The root of the **main working tree** of the git repository `cwd` is in, as the daemon resolved
   * it — what a client groups a session by instead of the raw `cwd`.
   *
   * A session in a *linked* worktree (`<repo>/.claude/worktrees/x`, or any `git worktree add`
   * location, including one outside the repository directory) names the repository it was cut from,
   * not the worktree: grouping by `cwd` split one repository into one folder per worktree (#914).
   * Resolved from git's own records (`.git` file → `gitdir:` → `commondir`), never from the shape of
   * the path, which is why only the daemon can answer it — a browser tab has no filesystem.
   *
   * Absent when `cwd` is in no git working tree (or a daemon older than the field); a client falls
   * back to `cwd`.
   */
  repoRoot: z.string().min(1).optional(),
  projectId: ProjectId.optional(),
  worktreeId: WorktreeId.optional(),
  status: SessionStatus,
  startedAt: Timestamp,
  /**
   * When the session was last *worked on* - the thing `claude --resume` and `codex resume` show.
   * While a binding of this daemon's is executing it (`alive`) that is the daemon's clock at its
   * last emitted event; for a `dead` or `controlled` conversation it is the transcript file's mtime,
   * which is the only witness the daemon has for work done outside it.
   *
   * Optional on purpose: a daemon older than this field omits it, and a client must fall back to
   * `startedAt` (plus whatever transcript it happens to hold) rather than showing nothing.
   */
  modifiedAt: Timestamp.optional(),
  lastSeq: z.number().int(), // -1 means no events emitted yet; not nonnegative by design
  /**
   * What is executing this conversation now — see {@link SessionState}.
   *
   * **Defaults to `dead`, and the previous default of `occupied` is the mistake to avoid repeating.**
   * That one reasoned "an absent state is unknown, and unknown takes the cautious branch" — the rule
   * this model was built on and which was then reversed, because being wrong toward `occupied` blocks
   * a legitimate user with *no recourse*, while being wrong toward `dead` risks a second writer that
   * divergence detection already watches for.
   *
   * Note what an absent `state` actually means here: not "nothing can be seen running it" but "this
   * peer does not speak the field". Reaching `occupied` for that is worse still — it makes every
   * session from an older daemon permanently read-only and un-awakenable, which is a protocol
   * mismatch presented to the user as a running process they must stop. Legacy peers that send
   * `class` never reach this default at all; {@link withDerivedState} maps them first.
   */
  state: SessionState.default("dead"),
  /** What occupies it, when it is `occupied`. See {@link SessionOccupant}. */
  occupant: SessionOccupant.optional(),
  /**
   * Does the daemon named by `machineId` have a conversation row for this session?
   *
   * **A separate axis from {@link SessionState}, on purpose.** A session can be dead-and-tracked or
   * dead-and-untracked and they are different things: *untracked + dead* is a transcript found on
   * disk that KAX has never managed, so awakening it must *enrol* it — a create, not just a
   * spawn; *tracked + dead* is one KAX ran before whose process is gone, which already has
   * lineage, binding history and an archive to resume against. Collapsing the two axes into one
   * enum would repeat exactly the error `SessionClass` made: one field answering two questions.
   *
   * **Relative to `machineId`, and that is the whole meaning.** It is that daemon's database. A
   * client has no conversation store of its own, so "tracked by me" is not a question it can ask,
   * and the plain boolean plus the `machineId` already on this summary is all the wire needs.
   *
   * `.optional()` rather than defaulted, matching `modifiedAt` and `mode` above: a daemon older
   * than this field omits it, and "did not report" is a different statement from "reported no".
   * Both mean the same thing to a reader — an absent claim is not a claim — so read it as
   * `tracked === true` and never as `!tracked`.
   */
  tracked: z.boolean().optional(),
  /**
   * The durable conversation this live session executes (§2). Optional because a daemon older than
   * the split omits it, and because a client must keep treating `sessionId` as the handle it
   * attaches to either way — the id is additive information, not a replacement.
   */
  conversationId: ConversationId.optional(),
  /**
   * The live binding, flattened onto the summary so a roster row can say how a conversation is
   * being executed without a second round trip.
   *
   * `mode` is `.optional()` rather than defaulted: a daemon that predates the split omits it, and
   * defaulting would assert `sdk` for a mirror, which is the one value it is certainly not.
   */
  mode: SessionMode.optional(),
  /** The selected KAX provider instance, when the daemon knows one. */
  profileId: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  /**
   * A model somebody chose **while a turn was running**, waiting for that turn to settle (#1418).
   *
   * Not `model`, because `model` is the daemon's word for what the running conversation *is*
   * executing, and the turn in flight keeps the model it started under: the switch is applied
   * when the lifecycle next reaches `idle`, before any queued message is delivered, so the next
   * turn is the first one under it. Then this clears and `model` moves, with the ordinary
   * `binding_changed`.
   *
   * On the summary rather than in the client that picked it, for `permissionMode`'s reason: every
   * window has to be able to say "takes effect next turn", including the one that did not choose.
   * Absent means nothing is waiting, which is also what a daemon older than the field reports.
   */
  pendingModel: z.string().min(1).optional(),
  /**
   * This daemon holds a `session.setModel` sent mid-turn for the next turn rather than applying it
   * to the running one (#1418). A property of the daemon, stamped on every summary it writes so a
   * client can ask it per session without a machine-level handshake.
   *
   * **Absent means an older daemon**, which applies a mid-turn switch at once - into the turn in
   * flight. A client therefore offers the model picker during a turn only when this is `true`.
   */
  modelSwitchDefers: z.boolean().optional(),
  /**
   * How much of KAX's approval gate is off — flattened onto the summary for a reason stronger
   * than the round trip the fields above save.
   *
   * **A session where nobody is being asked has to look different in every window**, including the
   * one that did not switch it off and the one that opened afterwards. A mode kept only in the
   * client that set it would draw a gated session for everybody else, which is the failure this
   * whole surface exists to avoid — the daemon already refuses to let a *vendor*-disabled gate pass
   * silently (`Event::PermissionGateDisabled`), and KAX's own must not be quieter than that.
   *
   * Absent means `ask`, and that is a safe default rather than merely a compatible one: a daemon
   * that predates the field asks about everything.
   */
  permissionMode: PermissionMode.optional(),
  endpoint: z.string().min(1).optional(),
  /**
   * Whether somebody has declared this conversation finished — the `Done` gesture.
   *
   * A statement about the work, not about the process: it is orthogonal to `status` and to `state`,
   * and a done session is still listed, still attachable, and still awakenable. Nothing is hidden by
   * it; the client sorts on it and strikes the title through.
   *
   * **Absent means not done**, and that is a different rule from `tracked`, `mode` and `adapters`
   * above, where absence means "this peer does not speak the field". The difference is that there is
   * no harmful default here: a client that has never heard of `done` lists and orders everything
   * exactly as it does today. So `!done` is the correct reading, unlike `!tracked`.
   *
   * Omitted rather than sent as `false`, so a roster of sessions nobody has filed carries no extra
   * field per row.
   *
   * Not to be confused with the *archive* (`/archives/*`, `SessionArchive`), which is an encrypted
   * transcript backup and unrelated. See
   * `docs/superpowers/specs/2026-08-22-session-done-design.md` §1 for why the word differs.
   */
  done: z.boolean().optional(),
  /**
   * True when a person explicitly named this conversation (`session.rename`), distinguishing a
   * user-chosen name from a derived title or folder fallback (#998 §3 / #372).
   */
  userNamed: z.boolean().optional(),
  /**
   * Durability layer 1 warning (#998 §3 / #373): present only when Claude's retention sweep is
   * within 7 days, the local transcript vault does not already hold a mirrored copy, and the
   * session is `dead` (neither `alive` nor `occupied`).
   */
  cleanupThreat: SessionCleanupThreat.optional(),
  /**
   * The session this one is a **subagent** of — the agent's own child, not a person's.
   *
   * Claude Code writes a child it starts through its `Agent` tool to
   * `<project>/<sessionId>/subagents/agent-<agentId>.jsonl`; Codex writes a `spawn_agent` child as a
   * rollout with `thread_source: "subagent"`. Discovery adopts both as sessions of their own and names
   * the parent here (`docs/superpowers/specs/2026-09-03-native-subagents-design.md`). Set at
   * discovery from the transcript itself, so it needs no store and survives every restart.
   *
   * A child is **read-only**: no vendor offers a channel from outside the agent into a running
   * subagent, so the daemon refuses to awaken, take over or send to one, and a client offers no
   * composer. Absent means "not a subagent" — the same rule as `done`, and for the same reason: there
   * is no harmful default. A client that has never heard of the field lists the child as the
   * ordinary session it is; one that has keeps it out of the top-level roster and under its parent.
   */
  parentSessionId: SessionId.optional(),
  /**
   * The parent's tool call that started this subagent, when the vendor records it — Claude Code
   * writes it beside the child as `agent-<id>.meta.json`'s `toolUseId`. The other half of a client's
   * join between the parent's board row and the child's session: a mirrored parent's `tool_result`
   * names the child (`agentId`), but a live SDK stream's does not, so the child names the call.
   * Codex has no such record; its `spawn_agent` output names the child and that suffices.
   */
  parentToolCallId: z.string().min(1).optional(),
  /** Codex's path to a named child, used when a spawn returns a task name instead of a thread ID. */
  subagentPath: z.string().min(1).optional(),
  /**
   * What started this session — see {@link SessionSpawnSource}. Absent from a daemon older than the
   * field, and from any row it could not classify; a client renders nothing rather than a guess.
   */
  spawnSource: SessionSpawnSource.optional(),
  /**
   * The raw vendor value {@link spawnSource} was derived from (`sdk-cli`, `codex_exec`, …), for the
   * reader who wants the exact word. Informational only: nothing may branch on it.
   */
  spawnSourceDetail: z.string().min(1).max(128).optional(),
  /**
   * **Started by a script or an agent rather than a person at a prompt** — `claude -p`, an Agent SDK
   * job, `codex exec`. The daemon decides it from {@link spawnSource}, and never for a session KAX
   * started or one somebody took over — the take-over is remembered, so that holds after a restart.
   *
   * A client hides these by default (behind a setting) so a machine running agent reviews all day
   * does not bury the conversations people had. Absent means **not** automated — the same rule as
   * `done`, and for the same reason: there is no harmful default, and a session nobody could
   * classify is shown rather than hidden. Omitted rather than sent as `false`.
   */
  automated: z.boolean().optional(),
  /**
   * **This session was branched from another** ("Branch in new chat", #1027) — which one, from
   * where, and how. Absent means it was not. Deliberately not {@link parentSessionId}, which means
   * *subagent* and would file the branch under its source as a child.
   */
  branchedFrom: SessionBranchOrigin.optional(),
  /** Explicit resume is required before sending to a source stopped by a provider switch. */
  suspension: z.object({
    reason: z.enum(["provider-switched", "rewound"]),
    requestId: RequestId,
    targetVendor: Vendor,
    targetSessionId: SessionId.optional(),
    at: Timestamp,
  }).optional(),
}));
export type SessionSummary = z.infer<typeof SessionSummary>;

export const SessionListResult = z.object({
  type: z.literal("session.list.result"),
  sessions: z.array(SessionSummary),
});
export type SessionListResultMsg = z.infer<typeof SessionListResult>;

export const SessionLifecycle = z.object({
  type: z.literal("session.lifecycle"),
  sessionId: SessionId,
  change: z.enum(["created", "ended", "error"]),
  summary: SessionSummary,
  /**
   * The `session.spawn` this `created` answers, when that spawn carried a `requestId`.
   *
   * The other half of the correlation: without it a caller matches "the next session created with
   * my vendor in my cwd", which two callers spawning at the same instant both satisfy — so one
   * attaches its terminal to a process the other launched. Only ever set on `created`, and only for
   * a session that came from a correlated spawn; a mirror, a takeover and a rebind's `created` carry
   * nothing, because no request is waiting on them.
   */
  requestId: RequestId.optional(),
});
export type SessionLifecycleMsg = z.infer<typeof SessionLifecycle>;

export const Viewer = z.object({
  userId: UserId,
  name: DisplayName,
  /**
   * An opaque token naming *which* profile picture this person currently has, or absent for
   * somebody who has not set one (render their initials instead).
   *
   * **A version, not the image.** A presence roster is broadcast per session on every join, leave
   * and role change, so carrying the bytes here would put tens of kilobytes on a frame whose job is
   * to say who is watching. The token is what a client appends to `GET /users/{id}/avatar`, which
   * makes the response immutably cacheable: the URL changes exactly when the picture does, so a
   * reader fetches each person's face once however many rosters mention them.
   *
   * Only a relay can mint one - a daemon-local viewer has no account to hold a picture - so this is
   * absent on every locally-declared viewer by construction. See `Avatar.tsx` for the fallback.
   *
   * **The roster is the only carrier, so a change is not live.** The picture is uploaded to
   * `kax-api` (which owns `public."User"`), and that binary holds no client socket, so there is no
   * event announcing the new token; a watcher sees it on the next roster, which presence rebuilds on
   * any join, leave or role change. The uploader's own client updates itself without waiting. A
   * push would mean either publishing onto the relay's Redis bus - optional, so it cannot be the
   * only path - or moving an identity-table write onto the relay, which §10.1 reserves.
   */
  avatar: z.string().min(1).optional(),
});
export type Viewer = z.infer<typeof Viewer>;

export const PresenceViewer = Viewer.extend({
  role: Role.optional(),
  /** true = relay-authenticated principal; false = daemon-local self-declared (3a); absent = legacy local. */
  verified: z.boolean().optional(),
});
export type PresenceViewer = z.infer<typeof PresenceViewer>;

/**
 * What one removed span of a user turn was. The vendors add injected forms faster than this schema
 * ships, so it is an {@link openEnum}: a client that cannot name a kind still parses the event and
 * can say *how much* was injected.
 *
 * **There are two producers, and they inject in opposite directions.**
 * `crates/kax-adapter/src/mirror/human_input.rs`'s `InjectionKind::as_str` mints every member
 * below except the last: those describe material a vendor CLI *added* to a turn behind the human's
 * back, which the mirror then subtracts to recover what was actually typed. The last one is minted
 * by `kax-daemon` instead, and describes material KAX itself added on purpose. Both end up
 * meaning the same thing to a reader — "`fullText` has this in it and `text` does not" — which is
 * why they share an enum rather than getting one each.
 */
export const InjectedSpanKind = openEnum([
  /** A `<system-reminder>` block the CLI appended to the turn. */
  "system_reminder",
  /** A background-agent completion notice. */
  "task_notification",
  /** The CLI's own caveat preceding local command output. */
  "local_command_caveat",
  /** The captured stdout of a local command run from the prompt. */
  "local_command_stdout",
  /** The `[Request interrupted by user]` marker. */
  "interrupted",
  /** An `AGENTS.md` / `CLAUDE.md` dump folded into the turn. */
  "agents_instructions",
  /**
   * Messages the humans exchanged among themselves, carried into this turn as context.
   *
   * The one member KAX produces rather than removes. A message that @-mentions a person is held
   * back from the agent (`mentions.ts`); when somebody finally addresses the agent, the held
   * exchange is prefixed to that turn inside a labelled wrapper so the model learns what was decided
   * without having been interrupted while it was decided. `text` is what this sender typed;
   * `fullText` is that with the wrapper in front.
   */
  "human_side_conversation",
  /**
   * A `From <name>: ` label on one message of a **multi-author queue flush**.
   *
   * The second member KAX produces rather than removes. Messages queued while the agent was busy
   * are released as one turn, joined; when they came from more than one person, joining them
   * unlabelled would hand the model several people's instructions with no way to tell them apart.
   * A queue with a single author — the ordinary case — carries no label and therefore no span, so
   * those events stay byte-identical to an unqueued send's.
   */
  "queued_attribution",
  /**
   * The conversation a **branched** session was started from (#1027), carried into its first turn
   * as a delimited transcript because the target could not fork it natively — another vendor,
   * another machine, or a cut the vendor cannot make. The third member KAX produces: `text` is
   * the follow-up the person typed (possibly empty), `fullText` is the carried conversation and
   * then that.
   */
  "branch_context",
  /**
   * The reply-language reminder KAX appends to a turn when the sender pinned a reply language
   * (#1383, `SessionInput.replyLanguage`). The fourth member KAX produces: `text` is what the
   * person typed, `fullText` is that followed by a `<reply-language>` line.
   */
  "reply_language",
]);
export type InjectedSpanKind = z.infer<typeof InjectedSpanKind>;

/**
 * One span of non-human material removed from a user turn's payload: an agent-completion notice, a
 * `<system-reminder>`, an AGENTS.md dump.
 */
export const InjectedSpan = z.object({
  kind: InjectedSpanKind,
  chars: z.number().int().nonnegative(),
});
export type InjectedSpan = z.infer<typeof InjectedSpan>;

/**
 * Which piece of standing automation composed a turn — see {@link UserMessageData.origin}.
 *
 * A turn KAX's automation composed is entirely machine-made, so the rule below — a wholly injected
 * turn is reclassified to a `status` aside — would seem to catch it. It does not, deliberately.
 * These are not notifications *about* the session; they are the prompt the model actually received
 * and answered, and the round it opened is real work. Demoting them to asides would leave every
 * automated round with no head, which is the defect this field exists to prevent. `origin` is what
 * lets a client draw them as machine-authored without throwing the structure away.
 */
export const AutomationOrigin = openEnum(["goal_continuation", "loop_fire", "plugin", "reply_command"]);
export type AutomationOrigin = z.infer<typeof AutomationOrigin>;

/**
 * The plugin that composed a turn, when one did — see {@link UserMessageData.origin}.
 *
 * **Its own field rather than a richer `origin`, and the two are not alternatives.** `origin` is an
 * *open* enum: a value this build has never heard of is carried through rather than rejected
 * (`open-enum.ts`), which is exactly what makes adding `"plugin"` safe across versions — and also
 * exactly why it cannot carry the plugin's identity. An open enum holding a plugin id would be a
 * string this build cannot interpret, and an older daemon would pass it through unread. So the class
 * of the turn is the enum and the *who* is this struct, which the schema can describe and every peer
 * can validate.
 *
 * # Why the identity has to travel on the command rather than be inferred
 *
 * The alternative is to infer "a plugin did this" at the daemon from the connection, and it does not
 * work: a plugin's call arrives over the *signed-in person's* own socket, so at the daemon it is
 * indistinguishable from that person typing. The claim has to be made by the client that dispatched
 * it and carried with the turn, or it is not a claim at all.
 *
 * # What it does and does not reach
 *
 * It rides the event into every viewer's transcript and survives a restart, because it is a field on
 * the event rather than a client-side decoration — that is the whole reason the protocol change was
 * worth paying for. It does **not** reach an archive: an archive is the vendor's own transcript
 * bytes, which record nothing about who called KAX's plugin API. See `docs/known-limitations.md`.
 */
export const PluginTurnOrigin = z.object({
  pluginId: PluginId,
  /** The contribution that made the call, for a plugin with more than one entry point. */
  contributionId: PluginContributionId.optional(),
  /**
   * The plugin's display name as its own manifest gave it.
   *
   * A copy rather than a lookup, deliberately: a reader of a transcript — another machine's client,
   * a log, an export — may have no roster for the plugin at all, and an id alone would render as an
   * opaque string. The manifest is the plugin's own claim about itself and is not verified here,
   * which is why the id travels beside it and is what anything security-relevant keys on.
   */
  name: z.string().min(1).max(200).optional(),
});
export type PluginTurnOrigin = z.infer<typeof PluginTurnOrigin>;

/**
 * A human turn.
 *
 * `text` is what the person actually typed. That is not the same thing as what the model received:
 * a vendor CLI injects task notifications, slash-command markup, local command output and context
 * reminders into the *same* user turn, and rendering all of it as a chat bubble attributes machine
 * output to a person.
 *
 * So when the two differ, `fullText` carries the payload verbatim — nothing is dropped on the
 * wire, because somebody debugging an agent needs to see exactly what it was sent — and `injected`
 * says what was taken out to get from one to the other. Both are absent when the turn was human
 * end to end, which is the common case and keeps those events byte-identical to older daemons'.
 *
 * A client renders `text` as the bubble and puts `fullText` behind a disclosure. A turn that was
 * *entirely* injected is not a `user_message` at all: the adapter reclassifies it to a `status`
 * aside, since a notification drawn as somebody's speech is the bug this exists to fix.
 *
 * A turn KAX's own automation composed is an exception to that last rule, and {@link
 * AutomationOrigin} says why.
 */
export const UserMessageData = z.object({
  userId: UserId,
  name: DisplayName,
  text: z.string(),
  /** The full content sent to the model. Present only when it differs from `text`. */
  fullText: z.string().optional(),
  /** What `fullText` holds and `text` does not, in source order. Present only with `fullText`. */
  injected: z.array(InjectedSpan).optional(),
  /**
   * The people this turn named, if any — and therefore whether the agent received it at all.
   *
   * Present and non-empty means the turn was **held**: logged here for the humans, never handed to
   * the agent. That is not a rendering hint but the difference between a message the model has seen
   * and one it has not, so a client that ignores this field will confidently misattribute what the
   * agent knows.
   */
  mentions: z.array(MentionRef).optional(),
  /**
   * What caused this turn to exist, when it was not a person typing. Absent means it was.
   *
   * **Not an {@link InjectedSpanKind}**, and the distinction is the whole reason this field exists
   * rather than reusing that one. `injected` describes material *inside* a turn's text — `fullText`
   * has it and `text` does not — and every member is a span you could highlight. This describes the
   * turn's *origin*, and there is no span to point at: the engine composed the entire message.
   *
   * Load-bearing beyond attribution. `splitRounds` opens a round on a user message and `agentBoard`
   * clears its sub-agents on one, so automation that starts turns *without* one — which is exactly
   * what a vendor loop does — makes every firing pile into a single unbounded, headerless round and
   * lets sub-agent rows accumulate forever. Emitting a real user message with an `origin` keeps both
   * derivations working untouched and still lets a reader see the turn was not theirs.
   */
  origin: AutomationOrigin.optional(),
  /** Daemon-owned command result; never accepted from session.input. */
  replyCommandRunId: z.string().optional(),
  /**
   * The plugin that composed this turn, when one did — see {@link PluginTurnOrigin}.
   *
   * Present exactly when `origin` is `"plugin"`, and carried so the attribution survives reaching
   * another viewer and a replay. Absent for every human turn and for KAX's own automation, which
   * have no plugin to name.
   */
  pluginOrigin: PluginTurnOrigin.optional(),
  /**
   * This message **steered a running turn** rather than starting one (#1443).
   *
   * Logged where the agent actually read it — at a tool-call gap inside the turn — so it sits
   * between that turn's tool calls rather than opening a new round. A renderer labels it 引导 /
   * "Steer" and must not start a new round on it. Absent for every ordinary turn.
   */
  steer: z.boolean().optional(),
  /**
   * The `clientMsgId` of the `session.input` this message was logged for (#1503).
   *
   * Lets the client that sent it confirm *which* of its sends arrived without matching on text —
   * two identical prompts around a dropped connection are indistinguishable by text and order.
   * Present on every path that logs a client's send: direct delivery, a queued send drained after a
   * turn, a steer, and a held @mention. Absent when no client sent the turn (automation, a mirrored
   * terminal prompt) and on every event from a daemon older than this field, so a client must keep a
   * fallback for its absence. Other viewers see an opaque id they did not mint and ignore it.
   */
  clientMsgId: ClientMsgId.optional(),
});
export type UserMessageData = z.infer<typeof UserMessageData>;

/**
 * How far the recorded identity can be trusted (#893).
 *
 * `local` means the decider connected over the daemon's own transport, where the identity is
 * whatever that connection's `client.hello` claimed: nothing on this machine checks it. `name` stays
 * the claimed name, and a renderer shows it as "<name> (local, unverified)". Absent means the relay
 * stamped the identity, or the daemon itself decided (a stored rule, a contact channel).
 */
export const AttributionOrigin = z.enum(["local"]);
export type AttributionOrigin = z.infer<typeof AttributionOrigin>;

export const ApprovalResolvedData = z.object({
  requestId: RequestId,
  userId: UserId,
  name: DisplayName,
  decision: z.enum(["allow", "deny"]),
  scope: z.enum(["once", "session"]),
  /** See {@link AttributionOrigin}. */
  origin: AttributionOrigin.optional(),
  /**
   * `true` when nobody was asked: the session is in no-approval mode and KAX's gate allowed the
   * request on the name of whoever switched approvals off (#1417). A renderer files the pair — this
   * and its `permission_request` — below the default log level, because one tool call in that mode
   * otherwise puts two rows in the chat. The record itself is unchanged and still names the person.
   * Absent for every decision a person or a stored rule made.
   */
  automatic: z.boolean().optional(),
});
export type ApprovalResolvedData = z.infer<typeof ApprovalResolvedData>;

/**
 * Why a request can no longer be answered.
 *
 * One value per thing that retires a request without anyone deciding it, and a reader has to be
 * able to tell them apart: an unanswered question that was *refused* is not the same event as one
 * whose agent went away mid-question.
 *
 * - `expired` — a deadline answered for everyone. In `pty` mode the gate has already told the CLI
 *   **no** (`SessionApprovals`), so the tool call is refused, not merely forgotten.
 * - `session_ended` — the agent is gone: the CLI exited, or the session was stopped. Whatever the
 *   tool call was going to do, nothing is waiting on the answer any more.
 * - `rebound` — the conversation was rebound (§4.1 T1), so the process holding the question was
 *   replaced. The conversation continues; this particular question does not.
 * - `cancelled` — the turn the question belonged to was interrupted. The process is still alive and
 *   the conversation continues, but the work this call was part of has stopped, so the answer has
 *   nothing left to reach. ACP v2 says the same from the client's side: on cancellation, answer
 *   every outstanding permission request with the `cancelled` outcome.
 *
 * **An {@link openEnum} rather than a `z.enum`, and the history is the argument.** This was authored
 * closed on 2026-08-12, five days before `openEnum` existed, so its closedness was a default rather
 * than a decision — and `cancelled` is the proof the list grows. What a closed enum costs is *this
 * event's own defect*: a peer that rejects an unknown `cause` rejects the whole
 * `permission_withdrawn` and goes on rendering an actionable Allow / Deny for a question nothing can
 * answer. Every reader is already written for the tolerance — `crates/kax-protocol/src/lifecycle`
 * takes the conservative branch on a cause it cannot read, on the grounds that retiring a question
 * is recoverable and declaring a session over is not — so opening it makes the parser agree with
 * what the consumers already do.
 *
 * **`cause` is the withdrawer's honest account, not a classification of the daemon's intent, and the
 * difference shows up on exactly one path.** When a `pty` binding is rebound, its own gate withdraws
 * first — on its way down, before the daemon's rebind sweep runs — and all it knows is that its
 * terminal session ended, so those withdrawals arrive as `session_ended` rather than `rebound`. That
 * is true (the process really did end) rather than a mislabelling, and it is preferred to the
 * alternatives: making the daemon sweep first would emit two withdrawals for one request, and
 * having the adapter guess at the daemon's reason would have it assert something it cannot know.
 * `rebound` is therefore reliable as *"a rebind caused this"* but not exhaustive of rebinds — a
 * client that renders a per-cause message must not treat the absence of `rebound` as proof that no
 * rebind happened. `reason` is what to show a human; `cause` is for coarse branching.
 */
export const PermissionWithdrawalCause = openEnum([
  "expired",
  "session_ended",
  "rebound",
  "cancelled",
]);
export type PermissionWithdrawalCause = z.infer<typeof PermissionWithdrawalCause>;

/**
 * A `permission_request` that is no longer answerable, so a client can stop offering to answer it.
 *
 * **The defect this closes.** Nothing used to retire a request except a decision. When a gate's
 * deadline denied a call, when a CLI died with a question open, or when a rebind replaced the
 * process holding one, `kaxd` kept the id in its pending ledger, an escalation could still be in
 * flight, and every attached client kept rendering an *actionable* Allow / Deny for a decision that
 * could no longer land. Clicking it was caught rather than believed — the adapter threw, the audit
 * entry was retracted — so nothing false survived; what a user got was a button that answered a
 * question already answered, and the explanation afterwards instead of before.
 *
 * **Deliberately carries no identity.** There is no `userId`, no `name` and no `decision`, and there
 * never may be: this event exists precisely because the alternative — an `approval_resolved` naming
 * a synthetic approver — would put a decision nobody made into the audit trail and the archive. A
 * withdrawal must stay distinguishable from a human decision for as long as the record exists.
 *
 * `reason` is display text composed by whoever withdrew it (the adapter's gate, or the daemon), so a
 * reader is told *why* rather than only *that*. `cause` is what a client should branch on.
 */
export const PermissionWithdrawnData = z.object({
  requestId: RequestId,
  cause: PermissionWithdrawalCause,
  reason: z.string(),
});
export type PermissionWithdrawnData = z.infer<typeof PermissionWithdrawnData>;

/* ------------------------------------------------------------------ *
 * Questions: the agent asking its human something allow/deny cannot answer
 *
 * Design: `docs/superpowers/specs/2026-09-04-agent-questions-design.md`. Every vendor detail
 * below was **measured** against a live `claude` rather than read off a schema —
 * `crates/kax-claude-sdk/tests/live_questions.rs`, which kept it measured, was deleted in #1182
 * and **has not been replaced**: `packages/claude-host/test/live.test.mjs` drives a real `claude`
 * but never reaches an `AskUserQuestion` turn, and the round-trip cases below run against a
 * recorded fixture. So a vendor change to the question schema would not be caught by anything
 * today. Stated rather than implied — an unverified claim here is indistinguishable from a stale
 * one, which is the failure mode this note previously had.
 * ------------------------------------------------------------------ */

/**
 * How a question is answered. An {@link openEnum}, and that is the extension point.
 *
 * v1 renders choices only, which covers Claude's `AskUserQuestion` exactly and ACP's `options[]`
 * exactly. `text`, `number` and `boolean` — what an MCP `elicitation/create` form needs — can be
 * added later without a breaking change, and a client meeting a kind it cannot render degrades to
 * "answer in notes, or skip" rather than rejecting the whole event. A closed enum here would cost
 * what the permission translation matrix says closed enums cost: a peer that cannot read one value
 * discards the event and goes on showing a control that answers nothing.
 *
 * `multi_select` is **not** deferrable. Claude ships `multiSelect: true`, so a v1 without it would
 * mis-answer the first real ask that used one.
 */
export const AgentQuestionKind = openEnum(["select", "multi_select"]);
export type AgentQuestionKind = z.infer<typeof AgentQuestionKind>;

/** One thing a person may pick. */
export const AgentQuestionOption = z.object({
  /**
   * **KAX's own id, not the vendor's.** Claude's options carry no id at all (measured), so this
   * is synthesized at the adapter and never leaves KAX: an answer names ids, and the adapter
   * resolves them back to labels on the way out. Ids rather than labels on the wire because a
   * label is display text that a re-ask can change.
   */
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
  /** Monospace content for comparing options side by side. Optional — measured absent throughout. */
  preview: z.string().optional(),
});
export type AgentQuestionOption = z.infer<typeof AgentQuestionOption>;

export const AgentQuestion = z.object({
  /** Stable within this request; the answer refers to it. Synthesized, like an option's. */
  id: z.string(),
  prompt: z.string(),
  /** A short chip label beside the prompt (Claude's `header`). Display only. */
  header: z.string().optional(),
  kind: AgentQuestionKind,
  options: z.array(AgentQuestionOption),
  /** Whether a custom answer outside `options` is accepted. */
  allowOther: z.boolean(),
});
export type AgentQuestion = z.infer<typeof AgentQuestion>;

/**
 * The `data` of an `agent_question` — everything a card needs to render one ask.
 *
 * The `requestId` is the vendor's tool-call id, in the **same namespace** as a
 * `permission_request`'s, because both are agent→client requests retired by the same
 * `permission_withdrawn` and both make the session `requires_action`. One ledger, two kinds of
 * question.
 */
export const AgentQuestionData = z.object({
  requestId: RequestId,
  /** What asked, for display and for the audit trail. Never branched on. */
  vendorTool: z.string(),
  /**
   * Non-empty, and the constraint is load-bearing: an ask with no questions has nothing to render
   * and nowhere for a card's notes to attach. An adapter receiving one refuses it rather than
   * emitting an event whose only possible rendering is an empty box above a disabled composer.
   */
  questions: z.array(AgentQuestion).min(1),
  /** Whether this vendor carries free text back alongside the selections. */
  allowNotes: z.boolean(),
});
export type AgentQuestionData = z.infer<typeof AgentQuestionData>;

/**
 * One question's answer, inside a {@link QuestionAnsweredData}.
 *
 * Named for what it is rather than `QuestionAnswer`, which is the *command* in `commands.ts`: one
 * is a person's picks for a single question, the other is the whole message that carries them, and
 * a barrel exporting both under one name is a build error rather than a subtle bug only because
 * TypeScript happens to catch it.
 */
export const AnsweredQuestion = z.object({
  questionId: z.string(),
  /** Empty when the person answered with `other` or with notes alone. */
  optionIds: z.array(z.string()),
  /** A custom answer, when the question set `allowOther`. */
  other: z.string().optional(),
});
export type AnsweredQuestion = z.infer<typeof AnsweredQuestion>;

/**
 * The `data` of a `question_answered` — a person's answer, or their deliberate refusal to give one.
 *
 * **Always names a real person**, exactly as `approval_resolved` does and for the same reason. A
 * question nobody answered is a `permission_withdrawn`, which carries no identity precisely so the
 * two stay distinguishable forever.
 */
export const QuestionAnsweredData = z.object({
  requestId: RequestId,
  userId: UserId,
  name: DisplayName,
  /**
   * `skipped` is a *decision*: the person chose to let the agent proceed without them, and the
   * agent is told so. It is not the absence of an answer.
   */
  outcome: z.enum(["answered", "skipped"]),
  /** May be shorter than the ask's `questions`: a partial answer is accepted (see the design §4). */
  answers: z.array(AnsweredQuestion),
  notes: z.string().optional(),
  /** See {@link AttributionOrigin}. */
  origin: AttributionOrigin.optional(),
});
export type QuestionAnsweredData = z.infer<typeof QuestionAnsweredData>;

/* ------------------------------------------------------------------ *
 * The agent-activity vocabulary adopted from ACP v1
 *
 * Four payloads and four taxonomies, reimplemented from `schema/v1/schema.json` (blob
 * `a01db81…`) rather than ported from the Apache-2.0 SDK — the schema is the normative
 * artifact, and reimplementing avoids the notice/licence obligations §4 of the design sets
 * out for a port.
 *
 * **These shape the adapter boundary; `@kax/protocol` stays authoritative on the wire**
 * (D6). Nothing here replaces identity, leases, presence, share roles or fan-out, and none
 * of those has an ACP equivalent. What the alignment buys is that the agent-activity subset
 * — the part an external ACP peer could ever consume — projects onto v1 `SessionUpdate`
 * without a translation table full of judgement calls. The projection itself, with its
 * closed domain and loss rules, is `crates/kax-protocol/src/acp.rs`.
 *
 * Every taxonomy is an {@link openEnum}: ACP marks `ToolKind` and `ToolCallStatus` fields
 * `x-deserialize-default-on-error`, i.e. tolerance is the protocol's own policy, and a
 * closed decode here would refuse a value the source protocol expects peers to survive.
 * ------------------------------------------------------------------ */

/**
 * What a tool call *is*, for choosing an icon and a progress treatment. ACP v1 `ToolKind`,
 * whose own description calls it a hint — so a renderer must not branch on it for anything
 * load-bearing, and `other` is the schema's stated default.
 */
export const ToolKind = openEnum([
  "read", "edit", "delete", "move", "search", "execute", "think", "fetch", "switch_mode", "other",
]);
export type ToolKind = z.infer<typeof ToolKind>;

/**
 * Where a tool call is in its lifecycle. ACP v1 `ToolCallStatus`.
 *
 * `pending` covers both "input is still streaming" and "waiting for approval", which is ACP's
 * conflation and is kept rather than fixed: KAX tells those apart by whether a
 * `permission_request` is outstanding, and inventing a fifth value here would put a
 * KAX-only member into a taxonomy whose whole purpose is to be the shared one.
 */
export const ToolCallStatus = openEnum(["pending", "in_progress", "completed", "failed"]);
export type ToolCallStatus = z.infer<typeof ToolCallStatus>;

/** How far along one plan entry is. ACP v1 `PlanEntryStatus`. */
export const PlanEntryStatus = openEnum(["pending", "in_progress", "completed"]);
export type PlanEntryStatus = z.infer<typeof PlanEntryStatus>;

/** How important one plan entry is. ACP v1 `PlanEntryPriority`. */
export const PlanEntryPriority = openEnum(["high", "medium", "low"]);
export type PlanEntryPriority = z.infer<typeof PlanEntryPriority>;

/** One task in the agent's plan. ACP v1 `PlanEntry`; all three fields are required there too. */
export const PlanEntry = z.object({
  /** Human-readable description of what this task aims to accomplish. */
  content: z.string(),
  priority: PlanEntryPriority,
  status: PlanEntryStatus,
});
export type PlanEntry = z.infer<typeof PlanEntry>;

/**
 * The `data` of a `plan` event — the agent's whole execution plan.
 *
 * **Complete every time.** ACP requires an agent to send every entry with its current status
 * and a client to replace what it held, and KAX keeps that rule: an empty `entries` means
 * *the plan is now empty*, not *nothing changed*.
 */
export const PlanData = z.object({
  entries: z.array(PlanEntry),
});
export type PlanData = z.infer<typeof PlanData>;

/**
 * Who is running a piece of standing automation, and therefore who may stop it.
 *
 * `kax` is the engine in `kaxd`; `vendor` is a goal belonging to a vendor CLI that KAX is
 * only *watching* — a mirrored session, where KAX cannot drive anything. The distinction is not
 * cosmetic: a `vendor` row renders with no controls at all, because offering a stop button for a
 * loop KAX does not own would be offering a button that cannot work.
 *
 * An open enum so a third source (a relay-side scheduler, say) degrades to unknown — and an unknown
 * source must be treated as `vendor` is, i.e. read-only, which is the safe direction.
 */
export const AutomationSource = openEnum(["kax", "vendor"]);
export type AutomationSource = z.infer<typeof AutomationSource>;

/**
 * How far along a goal is.
 *
 * Five states, and the split between the first two and the last three is what a client renders on:
 * `active` and `paused` are live and controllable, `achieved`/`failed`/`cleared` are terminal and
 * the row becomes a summary of what happened.
 *
 * **Codex's five vendor states are not here**, and that is deliberate. `blocked`, `usageLimited` and
 * `budgetLimited` all mean *active, and not currently progressing*, so they map to `active` plus a
 * {@link GoalData.statusDetail}. Widening this enum to the union of every vendor's would make the
 * common case — "is this thing running?" — require knowing all five of somebody else's names.
 */
export const GoalStatus = openEnum(["active", "paused", "achieved", "failed", "cleared"]);
export type GoalStatus = z.infer<typeof GoalStatus>;

/**
 * The subset of {@link GoalStatus} a *client* may ask for.
 *
 * `achieved` and `failed` are verdicts and only the engine mints them. A client that could set
 * `achieved` could file a goal as met without anything having been checked, which is the one write
 * that would make the whole feature untrustworthy — the record would say a condition was satisfied
 * when all that happened was somebody clicked.
 */
export const GoalStatusRequest = z.enum(["active", "paused", "cleared"]);
export type GoalStatusRequest = z.infer<typeof GoalStatusRequest>;

/** One verdict from the evaluator. `reason` is model output — render as text, never as markup. */
export const GoalCheck = z.object({
  met: z.boolean(),
  reason: z.string().optional(),
  at: Timestamp,
});
export type GoalCheck = z.infer<typeof GoalCheck>;

/**
 * The `data` of a `goal` event — the whole standing objective, every time.
 *
 * `turns`, `tokensUsed` and `elapsedMs` are counted by KAX from events it already normalizes,
 * rather than read from a vendor: only one of the three providers reports anything comparable, so
 * counting is the only way all three can populate the same field.
 *
 * `tokenBudget` and `maxTurns` are optional because a goal without either is legitimate and is what
 * both vendor CLIs offer by default. They are the only ceiling this feature has, which is why the
 * engine checks them *before* spending an evaluator call.
 */
export const GoalData = z.object({
  objective: z.string(),
  status: GoalStatus,
  source: AutomationSource,
  turns: z.number().int().nonnegative(),
  tokensUsed: z.number().int().nonnegative(),
  elapsedMs: z.number().int().nonnegative(),
  tokenBudget: z.number().int().positive().optional(),
  maxTurns: z.number().int().positive().optional(),
  lastCheck: GoalCheck.optional(),
  /**
   * A vendor state with no KAX equivalent, carried verbatim for display — Codex's `blocked`,
   * `usageLimited`, `budgetLimited`. A free string rather than an enum because KAX neither
   * produces nor interprets these; it only shows them beside a `status` of `active`.
   */
  statusDetail: z.string().optional(),
  /** Set when this goal was adopted from a vendor's at take-over — see the design's §11.1. */
  adoptedFrom: AutomationSource.optional(),
  /** Who set it. Absent on a `vendor` goal, whose owner KAX cannot know. */
  setBy: UserId.optional(),
});
export type GoalData = z.infer<typeof GoalData>;

/** How far along a loop is. No verdict states: a loop has nothing to judge. */
export const LoopStatus = openEnum(["active", "paused", "cleared"]);
export type LoopStatus = z.infer<typeof LoopStatus>;

/**
 * The subset of {@link LoopStatus} a client may ask for — which is all of it.
 *
 * A separate name anyway, rather than reusing `LoopStatus` in the command: the two are the same
 * *today* only because a loop has no verdict, and a closed enum in the command is what keeps an
 * engine-only state from becoming settable the moment one is added. It also keeps the goal and loop
 * commands the same shape, which is worth more than the line it costs.
 */
export const LoopStatusRequest = z.enum(["active", "paused", "cleared"]);
export type LoopStatusRequest = z.infer<typeof LoopStatusRequest>;

/**
 * How a loop decides when to fire next.
 *
 * `interval` is a period the user set. `dynamic` is the agent pacing itself — it asks for the next
 * delay at the end of each turn, which is the mode that suits waiting on something whose timing
 * nobody knows in advance.
 *
 * **A discriminated union rather than a `mode` beside two optional fields**, and that is the whole
 * point of the shape. The two payloads are mutually exclusive, and the alternative — `everySeconds?`
 * and `delaySeconds?` plus a cross-field refinement — puts that rule somewhere only a runtime parse can
 * see it. Here it is in the type: TypeScript rejects both-or-neither at the call site, the emitted
 * JSON Schema carries it as a `oneOf`, and the generated Rust gets an enum with a payload instead of
 * two `Option`s and a comment asking the reader to trust the daemon. A refinement also cannot be a
 * member of a `z.discriminatedUnion`, which is where the command carrying this ends up.
 *
 * (Spelling that construct out in prose here would trip `schema/fence.test.ts`, whose site scanner
 * reads the source as text — hence the roundabout wording rather than the obvious one.)
 */
// One exported const per branch, as every other discriminated union here declares them: an
// anonymous object literal inline in the union emits as an inline JSON Schema object, which a struct
// generator has no name to give. See schema/unions.test.ts.
export const LoopScheduleInterval = z.object({
  mode: z.literal("interval"),
  /**
   * How long to wait between fires. Clamped by the engine to `[60, 86_400]`.
   *
   * **A duration and not a cron expression**, which is a narrowing worth stating because the obvious
   * design is a cron and Claude's own `/loop` uses one internally. Three reasons:
   *
   * - It is what the feature is actually asked for. `/loop 5m <prompt>` is a *period*; the cron in
   *   Claude's implementation is a translation of one — a step expression over the minute field —
   *   rather than anything a user typed. (Not quoted literally here: a cron step contains the
   *   sequence that closes a block comment, which is how this paragraph broke the build once.)
   * - A cron is evaluated in a **zone**, and this engine lives in a daemon that restarts, spans
   *   machines, and serves clients in other zones. "Every weekday at 09:00" then has to survive DST,
   *   a daemon that was down at 09:00, and a viewer who is not in the daemon's zone — three classes
   *   of bug a period does not have.
   * - It costs a dependency. There is no cron parser in this workspace, and a hand-rolled one is
   *   another thing to get subtly wrong.
   *
   * So calendar scheduling is **deliberately out of scope**: a loop repeats within a working
   * session, and "run the nightly check at 02:00" is a scheduled task, which is a different feature
   * with a different owner. If it is ever wanted, it arrives as a third `mode` rather than by
   * reinterpreting this field.
   */
  everySeconds: z.number().int().positive(),
});
export const LoopScheduleDynamic = z.object({
  mode: z.literal("dynamic"),
  /**
   * Seconds until the next fire — **optional, because in this mode nobody has chosen one yet.**
   *
   * That is the whole point of `dynamic`: the agent picks the delay at the end of each turn. So on
   * the *command* that creates the loop there is no delay to state (the first fire is immediate),
   * and on the first *event* there is none either. Requiring it here would force a client to invent
   * a number the engine discards on the next turn.
   *
   * When present it means two different things by direction, and both are useful:
   * - on a command — the initial delay, i.e. *start checking in ten minutes* rather than now;
   * - on an event — the value the agent asked for **after** the engine's clamp, so a client shows
   *   what will happen instead of what was requested.
   *
   * {@link LoopData.nextFireAt} is the authoritative answer to *when*, and it is always present on a
   * live loop. This field is what a reader is told about the cadence, not how the daemon computes it.
   */
  delaySeconds: z.number().int().positive().optional(),
});

export const LoopSchedule = z.discriminatedUnion("mode", [LoopScheduleInterval, LoopScheduleDynamic]);
export type LoopSchedule = z.infer<typeof LoopSchedule>;

/**
 * The `data` of a `loop` event — the whole schedule, every time.
 *
 * `nextFireAt` is computed by the daemon rather than by each client, because only the daemon knows
 * when the last fire actually happened — a fire is skipped when the session is mid-turn, so the
 * period alone does not determine the next one. Two clients deriving it from `everySeconds` would
 * disagree with each other and with the engine, and all three would be sure.
 */
export const LoopData = z.object({
  status: LoopStatus,
  source: AutomationSource,
  schedule: LoopSchedule,
  prompt: z.string(),
  fires: z.number().int().nonnegative(),
  lastFireAt: Timestamp.optional(),
  nextFireAt: Timestamp.optional(),
  maxFires: z.number().int().positive().optional(),
  setBy: UserId.optional(),
});
export type LoopData = z.infer<typeof LoopData>;

/**
 * Where one MCP server stands, in claude's vocabulary — which is adopted rather than invented
 * because it is the one both vendors can be mapped onto without loss:
 *
 * | KAX        | claude `system/init`  | codex `mcpServer/startupStatus/updated` |
 * |--------------|-----------------------|-----------------------------------------|
 * | `pending`    | `pending`             | `starting`                              |
 * | `connected`  | `connected`           | `ready`                                 |
 * | `failed`     | `failed`              | `failed`                                |
 * | `needs-auth` | `needs-auth`          | `failed` + `reauthenticationRequired`   |
 * | `disabled`   | `disabled`            | `cancelled`                             |
 *
 * `pending` is **not a failure**: claude reports a remote server with a cached tool list as pending
 * until its first call, and a dropped connection returns to pending while it reconnects. An open
 * enum so a vendor's next state degrades to unknown instead of failing the whole roster.
 */
export const McpServerStatus = openEnum(["pending", "connected", "failed", "needs-auth", "disabled"]);
export type McpServerStatus = z.infer<typeof McpServerStatus>;

/**
 * Who declared an MCP server: `session` is KAX's own `SpawnArgs.mcpServers`, `vendor` is the
 * CLI's ambient configuration (`~/.codex/config.toml`, a `.mcp.json`), which KAX reads back but
 * did not write. The split is what lets a client say *your* server failed versus *the machine's*
 * did — the fix for each is in a different place.
 */
export const McpServerOrigin = openEnum(["session", "vendor"]);
export type McpServerOrigin = z.infer<typeof McpServerOrigin>;

/** One MCP server as the session sees it. */
export const McpServerState = z.object({
  name: z.string(),
  status: McpServerStatus,
  origin: McpServerOrigin.optional(),
  /** How many tools it advertises, once connected. Absent when the vendor has not said. */
  tools: z.number().int().nonnegative().optional(),
  /** The vendor's own words about a failure, verbatim. Render as text, never as markup. */
  error: z.string().optional(),
});
export type McpServerState = z.infer<typeof McpServerState>;

/**
 * The `data` of an `mcp_status` event — every MCP server the session has, every time.
 *
 * **Complete every time**, as {@link PlanData} is: an empty `servers` means *there are none*, not
 * *nothing changed*. Sorted by name by the emitter so two rosters compare as arrays.
 */
export const McpStatusData = z.object({
  servers: z.array(McpServerState),
});
export type McpStatusData = z.infer<typeof McpStatusData>;

/**
 * Where a subagent stands. `cancelled` is a stop — somebody's, or the parent's own. Open, so a
 * status a newer daemon learns degrades to a value a reader can still show rather than failing
 * the event.
 */
export const SubagentStatus = openEnum(["running", "completed", "failed", "cancelled"]);
export type SubagentStatus = z.infer<typeof SubagentStatus>;

/** The most a `subagent` event carries of the brief it was given. See {@link SubagentData.prompt}. */
export const SUBAGENT_PROMPT_LIMIT = 2000;

/**
 * The `data` of a `subagent` event — one subagent, as it is now.
 *
 * **A complete snapshot every time**, as {@link McpStatusData} is: a reader replaces what it held
 * for `subagentId` and never merges. The key is the one every event a subagent produced carries
 * (`subagentId`, see `SUBAGENT_ID_KEY` in `kax_protocol::lifecycle`), which is what keeps this
 * event out of the parent's transcript and out of its lifecycle: it is *about* the agent.
 *
 * The prompt is truncated to {@link SUBAGENT_PROMPT_LIMIT} characters; the full brief is the
 * `input.prompt` of the `tool_call` named by `toolCallId`, which is already in the same log — so
 * "the full text on request" is a lookup, not a second copy of it in every progress event.
 */
export const SubagentData = z.object({
  /** The agent's own id: Claude's `agentId` (= `task_started.task_id`), a Codex child `threadId`. */
  subagentId: z.string(),
  /** The parent's tool call that spawned it (Claude's `Agent` tool use, Codex's `spawnAgent`). */
  toolCallId: z.string().optional(),
  /** The agent that spawned this one, when it is not the session itself (a nested subagent). */
  parentSubagentId: z.string().optional(),
  /** The vendor's agent type or role: Claude's `subagent_type`, Codex's `agentRole`. */
  agentType: z.string().optional(),
  /** A name the vendor gave it: Codex's `agentNickname`. */
  name: z.string().optional(),
  /** The one-line description of what it was asked to do. */
  description: z.string().optional(),
  /** The brief, at most {@link SUBAGENT_PROMPT_LIMIT} characters. */
  prompt: z.string().optional(),
  /** `true` when {@link SubagentData.prompt} was cut. */
  promptTruncated: z.boolean().optional(),
  /** Runs in the background: the spawning tool call returned without waiting for it. */
  background: z.boolean().optional(),
  /** Nesting depth: 1 for an agent the session spawned, N+1 for one a depth-N agent spawned. */
  depth: z.number().int().positive().optional(),
  status: SubagentStatus,
  /** Tokens it has used so far. */
  totalTokens: z.number().int().nonnegative().optional(),
  /** Tool calls it has made so far. */
  toolUses: z.number().int().nonnegative().optional(),
  /** How long it has run, in milliseconds, as the vendor reports it. */
  durationMs: z.number().int().nonnegative().optional(),
  /** The tool it called most recently. */
  lastToolName: z.string().optional(),
  /**
   * A present-tense line about what it is doing now. Claude sends it only when progress summaries
   * are on (a per-machine setting, off by default), and as its final summary when it ends.
   */
  summary: z.string().optional(),
  /** Why it failed, in the vendor's words. Render as text. */
  error: z.string().optional(),
  /** Housekeeping the vendor asks hosts to leave out of activity indicators. */
  ambient: z.boolean().optional(),
  /** Whether `session.subagent.stop` can stop it now. */
  canStop: z.boolean().optional(),
  /** Whether `session.subagent.background` can move it to the background now. */
  canBackground: z.boolean().optional(),
  /** Whether `session.subagent.input` can send a direct message to it now. */
  canInput: z.boolean().optional(),
});
export type SubagentData = z.infer<typeof SubagentData>;

/**
 * The largest pull request number {@link PrData} accepts.
 *
 * `Number.MAX_SAFE_INTEGER`, because the two ends of this wire disagree about what a number is: the
 * generated Rust field is an `Option<i64>`, which holds far more, while every TypeScript consumer
 * holds a JS number. A value in `(2^53, i64::MAX]` would be normalized by the daemon, sent, and
 * silently rounded on arrival — so the schema states the range both ends represent exactly, and
 * both normalizers refuse a value outside it rather than passing one along to be corrupted.
 *
 * No real pull request is anywhere near it: GitHub's repository-scoped counters are six figures.
 */
export const PR_NUMBER_MAX = Number.MAX_SAFE_INTEGER;

/**
 * The `data` of a `pr` event — a pull request this session opened.
 *
 * ## Why this event exists at all
 *
 * Claude's transcript carries a `pr-link` record when a PR the session opened is recognised:
 * `{sessionId, prNumber, prUrl, prRepository}`. KAX's normalizer listed it under "dropped:
 * metadata about a PR the session opened" — on both the TypeScript and the Rust side — so it was
 * **read and thrown away**, and a session that had opened three PRs read exactly like a session
 * that had opened none.
 *
 * That matters more than one field of bookkeeping usually would, because of **where the fact comes
 * from**. It is read out of the vendor's own transcript: no network call, no credential and no rate
 * limit, and it is recorded whether or not any tooling is installed on the machine.
 *
 * The daemon *does* have a second, richer PR surface — `vcs.remote.prs`, which asks the `gh` CLI for
 * the branch's open pull requests — and the two are deliberately different questions. That one is
 * live and forge-verified but needs `gh` installed *and* authenticated, and it reports what is open
 * **now**. This one is session history: what this session opened, whenever it opened it, and
 * whether or not the PR is still open. Neither is a substitute for the other.
 *
 * ## Numbers, and what is not modelled
 *
 * `number` and `url` are both optional because the record's own fields are: a transcript is
 * vendor-written text, and one of these being absent is a thinner event rather than a reason to
 * drop the whole line. A consumer that needs both must check both.
 *
 * `repository` is `owner/repo` as the vendor spelt it — **not parsed into an owner and a name**.
 * The daemon's `vcs.remote` does parse a remote URL (`{owner, repo}`), and the two deliberately do
 * not converge here: that one has a URL in a known shape to parse, while this is already a pair of
 * strings the vendor chose, and splitting it would invent a validation the source never applied.
 *
 * ## What it is not
 *
 * Not a claim the PR still exists, is open, or belongs to this repository — a `pr-link` records
 * what was true when the session opened it, and nothing here is re-checked. It is not a
 * replacement event like {@link PlanData}: a session that opens three PRs emits three, and a reader
 * keeps the set.
 */
export const PrData = z.object({
  /**
   * The PR's number, when the vendor recorded one. See {@link PR_NUMBER_MAX} for why it is capped.
   */
  number: z.number().int().positive().max(PR_NUMBER_MAX).optional(),
  /**
   * The PR's URL. `http`/`https` only, and length-capped.
   *
   * The scheme is pinned because this value reaches a clickable surface and it is vendor-written
   * text off a disk: a `javascript:` or `file:` URL arriving through a field that reads like a link
   * is the same class of problem {@link PluginInstallSourceUrl} refuses on the daemon side.
   *
   * **Who enforces it, stated honestly.** The normalizers copy the vendor's string verbatim (both
   * of them, deliberately — see `pr_link_record`), and the generated Rust `PrData` does not check
   * the pattern. What *does* enforce it is every TypeScript consumer that parses with this schema;
   * `store/session-prs.ts` is the one today. A consumer that renders a `pr` event without parsing
   * it first is holding an unvalidated vendor string and must check the scheme itself.
   */
  url: z.string().url().max(2048).regex(/^https?:\/\//).optional(),
  /** `owner/repo`, as the vendor wrote it. */
  repository: z.string().min(1).max(256).optional(),
  /**
   * The **vendor's** own session id, not KAX's.
   *
   * Named to say whose it is, because the record's field is just `sessionId` and both this protocol
   * and the daemon already have a `sessionId` meaning KAX's handle. `SessionId` is an unbranded
   * `z.string().min(1)`, so the two are structurally identical and a consumer reading
   * `pr.sessionId` as KAX's would typecheck while being wrong. The daemon spells the same idea
   * `vendor_session_id` (`crates/kaxd/src/transcripts.rs`); this follows it.
   */
  vendorSessionId: z.string().min(1).optional(),
});
export type PrData = z.infer<typeof PrData>;

/**
 * The `data` of an `agent_thought_chunk` event — a piece of the model's own reasoning.
 *
 * Text only. ACP's chunk carries a full `ContentBlock` (text, image, audio, embedded
 * resource), and narrowing to text is a deliberate loss recorded in the projection's loss
 * rules: no vendor KAX drives emits non-text reasoning, and modelling four content shapes
 * to represent one would be schema nobody produces.
 */
export const AgentThoughtChunkData = z.object({
  text: z.string(),
});
export type AgentThoughtChunkData = z.infer<typeof AgentThoughtChunkData>;

/** Cumulative session cost. ACP v1 `Cost`; `currency` is an ISO 4217 code. */
export const UsageCost = z.object({
  amount: z.number(),
  currency: z.string().min(1),
});
export type UsageCost = z.infer<typeof UsageCost>;

/**
 * The `data` of a `usage_update` event — context window occupancy, and cost when known.
 *
 * As poor as ACP v1's, on purpose (see {@link EventKind}): `used`/`size` and an optional
 * cost, with **no input/output/cache-token breakdown**. A vendor that reports more should put
 * it where a richer consumer can find it rather than widening this shape, because widening it
 * is what makes the projection lossy.
 */
export const UsageUpdateData = z.object({
  /** Tokens currently in context. */
  used: z.number().int().nonnegative(),
  /** Total context window size in tokens. */
  size: z.number().int().nonnegative(),
  cost: UsageCost.optional(),
});
export type UsageUpdateData = z.infer<typeof UsageUpdateData>;

/**
 * The ACP-aligned subset of a `tool_call` event's payload.
 *
 * **A description of `event.data`, not a narrowing of it.** `SessionEvent.event.data` stays
 * `z.unknown()` (adapters normalise vendor payloads through it), so this schema types the
 * fields every adapter agrees on plus the two taxonomies adopted here. The vendor's own
 * `input` and `output` deliberately do not appear: they are arbitrary JSON including explicit
 * `null`, and a schema that claimed to describe them would be describing nothing.
 *
 * `name` is KAX's and has no ACP counterpart — ACP has only `title`, a human-readable
 * sentence. Keeping both is what lets the projection fill `title` without inventing prose:
 * `title` when the adapter set one, else `name`.
 */
/* ------------------------------------------------------------------ *
 * The lifecycle vocabulary taken from ACP v2, implemented as KAX-native (§3b)
 *
 * Read from `schema/v2/schema.json` at repo HEAD `7b160aeda86d123f37f7a9d201e642cd7ee12ef5`
 * (blob `de043e9ff03396e691df9e78a0da32746d3352ef`, 2026-08-17) — the same repo the v1
 * shapes above came from, at the same commit. **Reimplemented, not ported**, for §4's
 * reason.
 *
 * There is no v1 equivalent, which is the whole point: v1 has the gap as an open issue
 * (#554 — no protocol-level signal that a turn's updates have all been delivered). So this
 * is authoritative on the KAX wire (D6) and rides in `_meta` at an ACP v1 boundary, with
 * the standing rule that a conforming v1 peer may ignore `_meta` entirely — no KAX
 * behaviour may depend on one honouring it.
 *
 * The **state machine** — which input causes which transition, what a pending approval does,
 * and how interrupt, exit, rebind, late output and concurrent sends resolve — is
 * `crates/kax-protocol/src/lifecycle.rs`. It is deliberately not restated here: these two
 * schemas are the vocabulary, and three labels plus a `stopReason` are not a state machine.
 * ------------------------------------------------------------------ */

/**
 * Where the agent's **foreground** work is. ACP v2 `StateUpdate`'s `state`.
 *
 * - `running` — foreground work is in progress.
 * - `requires_action` — foreground work is blocked on a person: an outstanding
 *   {@link PermissionWithdrawnData permission request} is the only cause KAX models today.
 * - `idle` — the agent is ready to process a new prompt.
 *
 * Open, because v2's own is: its fourth arm is titled `other` and documents "custom or future
 * session state", with `_`-prefixed values reserved for implementation-specific extensions.
 * §3c's rule and v2's are the same rule, so a peer speaking a later variant round-trips.
 */
export const SessionActivityState = openEnum(["running", "requires_action", "idle"]);
export type SessionActivityState = z.infer<typeof SessionActivityState>;

/**
 * Why foreground work stopped. ACP v2 `StopReason`, plus four KAX causes v2 has no word for.
 *
 * The first five are v2's, verbatim. The last four are `_`-prefixed because v2 reserves that
 * prefix for exactly this — implementation-specific extensions — which is the same convention
 * §3c arrived at independently, so our values cannot collide with one ACP standardises later.
 *
 * - `_error` — the agent reported a failure. **Not necessarily terminal**: at codex-cli 0.147 a
 *   turn failure arrives as an `error` notification carrying `willRetry`, and KAX's normalizer
 *   drops that flag (a divergence the Codex contract gate already records against
 *   `params.error.message`). So this reason can be emitted for a turn that then continues, and
 *   the state machine deliberately recovers by moving back to `running` on the next output.
 * - `_exited` — the agent process ended, however it ended.
 * - `_stopped` — a client ended the session.
 * - `_rebound` — the conversation was rebound (§4.1 T1), so the process that held the foreground
 *   work was replaced. The conversation continues; that work does not.
 */
export const StopReason = openEnum([
  "end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled",
  "_error", "_exited", "_stopped", "_rebound",
]);
export type StopReason = z.infer<typeof StopReason>;

/**
 * The `data` of a `state_update` event.
 *
 * `stopReason` accompanies `idle` and nothing else — v2 puts it on the idle variant alone, and
 * the reason survives the flattening: `running` and `requires_action` are not stops.
 *
 * **The schema does not enforce that, and the tolerance is deliberate.** `{state:"running",
 * stopReason:"end_turn"}` and a bare `{state:"idle"}` both parse. Three reasons not to tighten it.
 * A future or `_`-prefixed state cannot be held to an invariant this build cannot state; a
 * discriminated union would put v2's own "custom or future session state" arm outside the schema;
 * and a cross-field refinement — the remaining option — is documented in `schema/README.md` as
 * **not surviving into the emitted artifact**, so the Rust and Go peers would not enforce it and
 * the three languages would disagree about which messages are legal. A field a reader can ignore
 * is a smaller defect than that. (The constraint fence in `schema/fence.test.ts` says the same
 * thing from the other end: a refinement added here has to be registered as unportable.)
 *
 * The obligation is enforced at the emitter instead, which is one implementation rather than
 * three: `crates/kax-protocol/src/lifecycle.rs` never produces either shape, and
 * `every_idle_edge_carries_a_reason_and_no_other_edge_does` is the fence. The tolerance itself is
 * asserted in `events.test.ts` so it stays a decision rather than an oversight.
 */
export const StateUpdateData = z.object({
  state: SessionActivityState,
  stopReason: StopReason.optional(),
});
export type StateUpdateData = z.infer<typeof StateUpdateData>;

export const ToolCallData = z.object({
  toolCallId: z.string().min(1),
  /** The vendor's tool name, verbatim — `"Bash"`, `"Read"`, `"shell"`. */
  name: z.string().min(1),
  /** Human-readable description of what the tool is doing. ACP `ToolCall.title`. */
  title: z.string().optional(),
  kind: ToolKind.optional(),
  status: ToolCallStatus.optional(),
});
export type ToolCallData = z.infer<typeof ToolCallData>;

export const Presence = z.object({
  type: z.literal("presence"),
  sessionId: SessionId,
  viewers: z.array(PresenceViewer),
});
export type PresenceMsg = z.infer<typeof Presence>;

/**
 * Who is owed an answer in this session, and how many times.
 *
 * ## Why this is its own event rather than a field on {@link SessionSummary}
 *
 * The badge has to reach a client that is **not** looking at the session — that is the entire point
 * of a badge — and two facts about the tree rule out the obvious homes for it:
 *
 * - `SessionSummary` is **broadcast**. `State::emit` pushes `Outgoing::Broadcast` and
 *   `emit_lifecycle` uses it, so a `pendingMentions` field on the roster would be a per-viewer
 *   number on a message every viewer receives — either a leak or a number that is wrong for
 *   everybody but one reader, depending on who it was computed for.
 * - A client attaches **per open panel** (`attachCounts` in the client's controller), so it holds
 *   the events of the sessions it is already showing and never the ones a badge is for. A count
 *   derived client-side from `user_message.mentions` would therefore be correct only where it is
 *   useless.
 *
 * So the count is pushed, and it is pushed as a map every client filters for its own `userId` rather
 * than as an addressed message per user. That costs nothing a session member did not already have:
 * every `@` is in the transcript they can read, so the counts are derivable by anyone attached, and
 * addressing them individually would buy privacy that does not exist while requiring the daemon to
 * route by identity rather than broadcast.
 */
export const MentionState = z.object({
  type: z.literal("mention.state"),
  sessionId: SessionId,
  /**
   * `userId` -> outstanding mentions, omitting anyone at zero.
   *
   * Emitted whenever the map **changes**, including when it becomes empty. An emptied map is how a
   * badge is told to clear, so it is the one payload that must never be suppressed as "nothing to
   * say" — and a session that has never appeared in a `mention.state` has nothing outstanding.
   *
   * The keys are {@link UserId}s, stated here rather than as `z.record(UserId, …)`: a two-argument
   * record emits `propertyNames`, which the Rust generator refuses rather than drop in silence, and
   * which `HashMap<String, i64>` could not honour if it were kept. Every other record in this
   * package is single-argument for the same reason — see `binding.ts`'s `env` and `mcpServers`,
   * whose keys are likewise constrained only in prose.
   */
  pending: z.record(z.string(), z.number().int().positive()),
});
export type MentionStateMsg = z.infer<typeof MentionState>;

/** One message waiting for a turn boundary. */
export const QueueEntry = z.object({
  /** Daemon-minted; what {@link SessionQueueRemove} names. */
  id: QueuedMessageId,
  userId: UserId,
  name: DisplayName,
  /** Exactly what was typed. Untrusted — render as text. */
  text: z.string(),
  /** When the daemon accepted it, which is the order the flush uses. */
  at: Timestamp,
  /**
   * The plugin that composed this message, when one did — see {@link PluginTurnOrigin}.
   *
   * **A queued message is the one piece of a turn that is on screen before it is a turn.** The
   * flush attributes correctly (the daemon writes the same two keys into the `user_message` it
   * emits when the queue drains), so what is missing without this field is the *wait*: a person
   * watching the strip sees a plugin's words drawn under their own name for as long as the session
   * is busy, which for a plugin's send is the ordinary case rather than a window — the GUI always
   * asks the daemon to queue, so a plugin's message into working session waits here first.
   *
   * The stamp is therefore published twice, once while the message waits and once when it lands,
   * and both readings come from the same client claim. As on the event, it is the sending client's
   * report and not something the daemon verified — see `SessionInput.pluginOrigin`.
   */
  pluginOrigin: PluginTurnOrigin.optional(),
  /** Daemon-owned result waiting for the agent. */
  replyCommandRunId: z.string().optional(),
  /**
   * Already handed to the agent as a steer, which has not read it yet (#1443).
   *
   * The agent reads it at its next tool-call gap, at which point it leaves the queue and is logged
   * as a `user_message` with `steer: true`. Until then it can still be removed or deferred to the
   * turn's end ({@link SessionQueueDefer}). Absent means it waits for the turn boundary.
   */
  steering: z.boolean().optional(),
  /**
   * The `clientMsgId` of the `session.input` that queued it (#1503), and the same id its
   * `user_message` carries once it drains. Lets the sender confirm *this* send was queued rather
   * than an identical one; absent from a daemon older than the field.
   */
  clientMsgId: ClientMsgId.optional(),
});
export type QueueEntry = z.infer<typeof QueueEntry>;

/**
 * Everything waiting to be sent to this session's agent, in flush order.
 *
 * **Broadcast on every change including when it empties**, and replayed to a connection on attach.
 * Both halves matter and the second is the one that is easy to drop: a queue is the only piece of
 * a conversation that exists *outside* the numbered stream, so a client that attached after the
 * message was queued has no other way to learn of it, and a viewer who could not see a colleague's
 * pending message would be surprised by a turn nobody appeared to send. An emptied list is how the
 * strip is told to disappear, so it must never be suppressed as "nothing to say" — the same rule
 * {@link MentionState} follows, and for the same reason.
 *
 * **Not a numbered event, deliberately.** A queued message has not been said to the agent yet, and
 * the archive records what the agent saw. The cost is stated rather than mitigated in the daemon:
 * a queue does not survive a daemon restart or a mirror eviction, and it is the client's shadow
 * copy that returns the text to the composer when that happens.
 */
export const QueueState = z.object({
  type: z.literal("queue.state"),
  sessionId: SessionId,
  entries: z.array(QueueEntry),
});
export type QueueStateMsg = z.infer<typeof QueueState>;

/**
 * Who implements a slash command.
 *
 * **Not a rebind tier**, and not the Tier 1/2/3 vocabulary the design argues in — those are ways
 * of deciding what *ought* to be unified. This is the only distinction a client acts on: a `kax`
 * command it dispatches itself, a `vendor` command it types into the message and sends.
 *
 * Closed rather than open, deliberately, and it is the one enum here that should be. An unknown
 * *source* has no safe reading: guessing `vendor` forwards a KAX command to the agent as text,
 * and guessing `kax` refuses one the agent would have run. A closed enum makes the daemon's
 * introduction of a third kind a parse failure at the boundary instead of a wrong action in the
 * composer — see {@link SlashCommandRefusal} for the case that goes the other way.
 */
export const SlashCommandSource = z.enum(["kax", "vendor"]);
export type SlashCommandSource = z.infer<typeof SlashCommandSource>;

/**
 * Why a command KAX implements is unavailable on this session.
 *
 * **An enum the client localises, not a sentence.** The daemon has no locale — this app ships `en`
 * and `zh-CN` — so a refusal written there would arrive in one language and stay in it. Same
 * reasoning as {@link ModeRefusalReason}, which the spawn path already resolves client-side.
 *
 * Open, unlike {@link SlashCommandSource}, because the asymmetry between them is the whole point:
 * a reason a client cannot name is still a reason it can *report* ("unavailable here"), and
 * degrading beats refusing to parse the message. A source it cannot name is an instruction it
 * cannot follow.
 *
 * `vendorLacksCapability` is `/model` on codex and gemini today: `can_set_model` is registered for
 * claude alone, so the in-place switch is claude's and the uniform restart-rebind path is #592.
 */
export const SlashCommandRefusal = openEnum(["vendorLacksCapability"]);
export type SlashCommandRefusal = z.infer<typeof SlashCommandRefusal>;

/** The plugin a prompt command came from: its id, and its display name for the menu's heading. */
export const SlashCommandPlugin = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
});
export type SlashCommandPlugin = z.infer<typeof SlashCommandPlugin>;

/**
 * One command the composer's `/` menu can offer.
 *
 * # The wire carries capability, not prose
 *
 * `description` and `argumentHint` are **vendor-only**, and their absence on a `kax` command is
 * a decision rather than an omission. A vendor's strings arrive already localised by the vendor —
 * the recorded claude fixture holds Chinese descriptions beside English ones — so they are
 * rendered as they came and never passed through i18n. KAX's own labels have to come from the
 * client's catalogue instead, because there is no locale in the daemon to write them in.
 *
 * Both are **untrusted**: a vendor description is rendered as text, never as markup.
 */
export const SlashCommand = z.object({
  /** Without the leading slash, so a renderer decides how to spell it. */
  name: z.string().min(1),
  source: SlashCommandSource,
  /** Vendor commands only. See above. */
  description: z.string().optional(),
  /** The argument grammar, vendor commands only — e.g. claude's `argumentHint`. */
  argumentHint: z.string().optional(),
  /** Present when the command exists but cannot be run on this session. */
  refusal: SlashCommandRefusal.optional(),
  /**
   * Present on a plugin's prompt (`/<plugin>:<name>`, spec 2026-10-16 "Plugin skills and prompts"),
   * naming the plugin it came from so the menu can group it under that name.
   *
   * Its `source` is `vendor`, and that is accurate for what a client does with it: it sends the
   * command as text, and the daemon expands it before the agent sees it. A new source would have
   * been a value an older client's closed {@link SlashCommandSource} rejects, losing the whole list;
   * as `vendor`, an older client offers it among the agent's commands and sends it correctly.
   */
  plugin: SlashCommandPlugin.optional(),
});
export type SlashCommand = z.infer<typeof SlashCommand>;

/**
 * Every command this session offers, KAX's and the vendor's together.
 *
 * **Per session, not per machine**, which is where this parts company with the model
 * advertisement: models are memoised on the vendor executable, while project (`.claude/commands`),
 * user and plugin commands depend on the working directory and on what is installed. Two sessions
 * on one machine legitimately offer different lists.
 *
 * **Broadcast on every change and replayed to a connection on attach**, following
 * {@link QueueState} exactly, including that an empty list is meaningful and must never be
 * suppressed as "nothing to say" — it is how a menu is told that what it was offering is gone.
 *
 * Not a field on {@link SessionSummary}: a vendor advertises upwards of eighty commands whose
 * descriptions run to a paragraph each, and a summary is broadcast on every state change.
 */
export const SessionCommands = z.object({
  type: z.literal("session.commands"),
  sessionId: SessionId,
  commands: z.array(SlashCommand),
  /**
   * Whether this session's running agent can take a message mid-turn as a **steer** (#1443).
   *
   * Asked of the live agent, like `commands`, so a rebind onto a vendor that cannot steer withdraws
   * it. Absent — every daemon built before this field, and every agent that cannot — means a message
   * sent mid-turn waits for the turn boundary, and a client offers only the queue.
   */
  canSteer: z.boolean().optional(),
});
export type SessionCommandsMsg = z.infer<typeof SessionCommands>;

/**
 * The answer to `commands.list` (`commands.ts`): what a draft's `/` menu may offer before any
 * session exists. Replied to the asker under its request id, never broadcast — a draft is one
 * person's, and nobody else's composer is looking at that folder with that vendor.
 */
export const CommandsListResult = z.object({
  type: z.literal("commands.list.result"),
  requestId: RequestId,
  vendor: Vendor,
  cwd: z.string().min(1),
  commands: z.array(SlashCommand),
});
export type CommandsListResultMsg = z.infer<typeof CommandsListResult>;

export const Turn = z.object({
  type: z.literal("turn"),
  sessionId: SessionId,
  holder: Viewer.nullable(),
  expiresAt: Timestamp.nullable(),
  /**
   * Who the lease was **taken from**, on the one path that takes it from somebody who had not
   * finished with it.
   *
   * Present only on a forced acquisition, and it is not decoration. Taking the keyboard from a
   * person mid-sentence is a thing done *to* them, and a holder name quietly changing in a status
   * line is not being told — it is the multi-human shape of a focus steal. With this on the event,
   * the person who lost it can recognise themselves (`takenFrom.userId === mine`) and say so
   * prominently, and every other viewer sees an attributed hand-over rather than a lease that
   * appeared to lapse.
   */
  takenFrom: Viewer.optional(),
});
export type TurnMsg = z.infer<typeof Turn>;

/**
 * What `session.takeover` will actually do — resolved in one call, from the two facts a client
 * already has.
 *
 * The state alone answers it for `dead` and `occupied`. `alive` needs the lease consulted, because
 * "take over a running session" means *take the keyboard* rather than *stop a process* — and that
 * is the session's own turn state, broadcast on the same channel as its summary, not a second
 * subsystem. This exists so no call site has to assemble the answer from two stores and get the
 * precedence wrong.
 */
export function takeoverKind(
  summary: Pick<SessionSummary, "state"> | undefined,
  turn: { holder: Viewer | null } | undefined,
  viewerUserId: string | undefined,
): "none" | "awaken" | "stop-process" | "take-lease" {
  if (summary === undefined) return "none";
  switch (summary.state) {
    case "dead":
      // Not a take-over at all: writing to it awakens it, with no button and no ceremony.
      return "awaken";
    case "occupied":
      return "stop-process";
    case "alive": {
      const holder = turn?.holder ?? null;
      // Nobody is holding it, or it is already mine: there is nothing to take.
      if (holder === null || holder.userId === viewerUserId) return "none";
      return "take-lease";
    }
  }
}

/** Folder adoption preview; all paths belong to the addressed machine. */
export const ProjectInspection = z.object({
  path: z.string(), registrationRoot: z.string(), vcs: z.string(),
  candidates: z.array(z.object({ path: z.string(), engine: z.enum(["godot", "web", "unknown"]), markers: z.array(z.string()) })).max(101),
  nestedRepositories: z.array(z.string()).max(1000),
  configurationPaths: z.array(z.string()).max(1000),
  incomplete: z.boolean(), warnings: z.array(z.string()).max(100),
});
export type ProjectInspectionMsg = z.infer<typeof ProjectInspection>;
export const ProjectInspectResult = z.object({
  type: z.literal("project.inspect.result"), requestId: RequestId, machineId: MachineId,
  inspection: ProjectInspection.optional(), error: z.string().optional(),
});
export type ProjectInspectResultMsg = z.infer<typeof ProjectInspectResult>;

export const ProjectListResult = z.object({
  type: z.literal("project.list.result"),
  projects: z.array(ProjectInfo),
  /** Local import picker only. Never send unregistered session summaries or advertise these paths over relay. */
  importableFolders: z.array(z.object({
    machineId: z.string(),
    path: z.string(),
    name: z.string(),
    sessionCount: z.number().int().positive(),
    lastActiveAt: z.string(),
  })).optional(),
});
export type ProjectListResultMsg = z.infer<typeof ProjectListResult>;

/**
 * Why a folder **cannot** be a project: `project.add` would refuse it (#878). The import page leaves
 * these out of its list and says why, rather than offering a tick that can only fail.
 *
 * - `filesystem-root`: `/`, a drive root, or a mounted volume's root.
 * - `home`: the home directory itself.
 * - `contains-home`: a folder above the home directory.
 * - `system`: a top-level system directory (`/usr`, `C:\Windows`, `C:\Users`, ...).
 *
 * Open, so a reason added later does not fail an older client's parse; an unknown one reads as
 * "refused, reason unspecified".
 */
export const FOLDER_REFUSALS = ["filesystem-root", "home", "contains-home", "system"] as const;
export const FolderRefusal = openEnum(FOLDER_REFUSALS);
export type FolderRefusal = OpenEnum<(typeof FOLDER_REFUSALS)[number]>;

/**
 * Why a folder that **could** be a project probably should not be one: the import page lists it but
 * does not tick it, and auto register skips it (#1382).
 *
 * - `missing`: the folder no longer exists (or is not a folder).
 * - `temp`: inside the machine's temporary directory.
 * - `install`: inside the folder KAX itself is installed in.
 * - `system`: inside a system directory (`C:\Windows\System32`, `/usr/lib`, `/Library`, ...).
 * - `scratch`: a folder an agent app made for a chat with no project — Codex's
 *   `Documents/Codex/<date>/...`.
 *
 * Open, for the reason {@link FolderRefusal} is; an unknown one reads as "not ticked by default".
 */
export const FOLDER_CAUTIONS = ["missing", "temp", "install", "system", "scratch"] as const;
export const FolderCaution = openEnum(FOLDER_CAUTIONS);
export type FolderCaution = OpenEnum<(typeof FOLDER_CAUTIONS)[number]>;

/** One folder's verdict. Neither field set: an ordinary folder, offered and ticked. */
export const FolderVerdict = z.object({
  /** Echoed exactly as it was asked, so the client matches by its own spelling. */
  path: z.string(),
  refusal: FolderRefusal.optional(),
  caution: FolderCaution.optional(),
});
export type FolderVerdictMsg = z.infer<typeof FolderVerdict>;

/** The answer to `project.vetFolders`: one verdict per path asked, in the order asked. */
export const ProjectVetFoldersResult = z.object({
  type: z.literal("project.vetFolders.result"),
  requestId: RequestId,
  machineId: MachineId,
  folders: z.array(FolderVerdict),
});
export type ProjectVetFoldersResultMsg = z.infer<typeof ProjectVetFoldersResult>;

export const ProjectLifecycle = z.object({
  type: z.literal("project.lifecycle"),
  change: z.enum(["added", "removed", "health"]),
  project: ProjectInfo,
  requestId: RequestId.optional(),
});
export type ProjectLifecycleMsg = z.infer<typeof ProjectLifecycle>;

export const WorktreeListResult = z.object({ type: z.literal("worktree.list.result"), projectId: ProjectId, worktrees: z.array(WorktreeInfo) });
export type WorktreeListResultMsg = z.infer<typeof WorktreeListResult>;

export const WorktreeLifecycle = z.object({
  type: z.literal("worktree.lifecycle"),
  change: z.enum(["created", "removed", "merged"]),
  worktree: WorktreeInfo,
  /** The `requestId` of the `worktree.create` / `worktree.remove` this answers, when it carried one. */
  requestId: RequestId.optional(),
});
export type WorktreeLifecycleMsg = z.infer<typeof WorktreeLifecycle>;

export const WorktreeStatusEvent = z.object({ type: z.literal("worktree.status"), worktreeId: WorktreeId, status: WorktreeStatus, files: z.array(FileStatusEntry).optional() });
export type WorktreeStatusEventMsg = z.infer<typeof WorktreeStatusEvent>;

/** A daemon's relay binding, ids and URLs only — never key material (§7.3). */
export const DaemonBindingInfo = z.object({
  bindingId: z.string().min(1),
  relayUrl: z.string().min(1),
  machineId: MachineId,
  workspaceId: z.string().min(1).optional(),
  /** Pinned trust mode recorded at enrolment (issue #981). Absent on bindings written before it. */
  trustMode: WorkspaceTrustMode.optional(),
  /**
   * Keys this binding's uplink refused to seal to, one sentence each (issue #924): a device the
   * relay lists that the account root did not certify, or an account whose root no longer matches
   * the one this machine pinned. The current state rather than a history, and never key material --
   * an id and a reason are the whole of each line.
   *
   * On `daemon.info`, which only the local owner is answered, because what it reports is a relay
   * that may be misbehaving -- the one channel that must not be the messenger. Absent or empty when
   * there is nothing to say, and from a daemon that predates it.
   */
  trustAlerts: z.array(z.string()).optional(),
  /**
   * Why this binding's uplink cannot currently refresh its owner and share list from the relay,
   * one sentence, while the most recent attempt failed. The uplink stays connected and keeps
   * sealing to the grantee set it last read, so a share revoked meanwhile keeps its access until
   * this clears -- worth telling the owner rather than only logging. Absent when the refresh is
   * working, and from a daemon that predates it.
   */
  relayRefreshError: z.string().min(1).optional(),
  /**
   * Set when this binding's relay forwarded a frame without stamping who sent it (#1005), one
   * sentence telling the owner to upgrade the relay. Such a relay predates relay-stamped sender
   * identity, so the daemon cannot tell who issued a remote command and does not serve any frame
   * it forwards unstamped; without this the owner would see only a machine ignoring its remote
   * clients. Absent while every frame has been stamped, and from a daemon that predates it.
   */
  relaySenderWarning: z.string().min(1).optional(),
});
export type DaemonBindingInfoMsg = z.infer<typeof DaemonBindingInfo>;

/**
 * {@link DaemonInfoResult.nodeVersion} for a daemon that spawns no Node.
 *
 * A sentinel rather than an absent field: `nodeVersion` has been **required** since protocol
 * 0.1.0, so omitting it would make a new daemon's `daemon.info.result` fail
 * {@link DaemonEvent}'s decode on any client built before this change — and that message is the
 * one a client most needs when the two halves are mismatched. Readers hide the segment instead;
 * an older reader shows `node none`, which is legible rather than broken.
 *
 * Readers should match it as a **prefix**: `kaxd` answered `none (rust kaxd <version>)` before
 * this became a sentinel, and a client adopts whatever daemon is already running. No Node version
 * begins with `none`, so nothing real is suppressed.
 *
 * Mirrored by `DAEMON_NODE_VERSION_NONE` in `crates/kax-protocol/src/lib.rs`.
 */
export const DAEMON_NODE_VERSION_NONE = "none";

/**
 * Which **source revision** a `kaxd` was built from — the identity `kaxVersion` cannot be.
 *
 * `kaxVersion` and `protocolVersion` are both the static `0.1.0` and have never been bumped, so
 * a daemon built three weeks ago reports the same two strings as one built a minute ago. That is
 * the whole of #451: nothing on the wire changed when the code did, so nothing could tell a client
 * it was talking to an engine that predates its own build.
 *
 * **A commit, not a build timestamp**, and the choice is the design. A build timestamp moves every
 * time anything is rebuilt — restarting a dev server, relinking after touching an unrelated crate —
 * so it reports *churn* rather than *drift*, and a diagnostic that fires on churn is one people
 * learn to ignore. A commit moves only when the code does, which is exactly the question being
 * asked. It is also the reproducible-build-safe choice by construction: two builds of the same
 * revision stamp identically, so this adds no source of nondeterminism to an artifact.
 *
 * **Both halves are load-bearing.** `commit` is what a bug report quotes and what makes the claim
 * checkable (`git log 14a58b1`). `committedAt` is the only thing that *orders* two builds: a client
 * holding two SHAs and no repository to ask cannot tell which came first, and "which came first" is
 * the entire question — see the client's `engineBuildSkew`.
 */
export const DaemonBuild = z.object({
  /** Abbreviated git commit SHA. Abbreviated because it is meant to be read and typed. */
  commit: z.string().min(1),
  /** The commit's own author/commit date, not the moment the binary was linked. */
  committedAt: Timestamp,
});
export type DaemonBuildMsg = z.infer<typeof DaemonBuild>;

export const DaemonInfoResult = z.object({
  type: z.literal("daemon.info.result"),
  pid: z.number().int().nonnegative(),
  /** The port actually bound, which differs from the requested one when `--port 0` was used. */
  port: z.number().int().nonnegative(),
  url: z.string().min(1),
  stateDir: z.string().min(1),
  logFile: z.string().min(1),
  /**
   * Minted once per boot. This is what lets a stale lock file be told from a live holder whose pid
   * the OS has since recycled, so the crash-recovery rule has a tie-breaker (§7.6).
   */
  nonce: z.string().min(1),
  /** The **running daemon's** own version — what a client renders as `kaxd <version>`. */
  kaxVersion: z.string().min(1),
  protocolVersion: z.string().min(1),
  /**
   * The Node interpreter this daemon spawns **Node-based adapters** with, or
   * {@link DAEMON_NODE_VERSION_NONE} when it spawns none. Never the daemon's own runtime:
   * `kaxVersion` is that, and a daemon that answers this with anything about itself is lying
   * about a field a reader prints as `node …`.
   *
   * `kaxd` is a static Rust binary that launches the `claude` and `codex` executables directly,
   * so it resolves no interpreter and sends the sentinel. It used to send
   * `"none (rust kaxd 0.0.0)"` — its own version, in the Node field — which is what made the
   * desktop app read `node none (rust kaxd 0.0.0)`.
   */
  nodeVersion: z.string().min(1),
  /** Gates exactly one thing: whether a client offers Stop. Otherwise display copy (§7.5). */
  /**
   * How this daemon came to exist. `login` means an OS mechanism started it — a Scheduled Task,
   * LaunchAgent or systemd user unit — which is distinct from `foreground` in a way that matters:
   * something is supervising it, so stopping it from a client achieves nothing because it comes
   * straight back. The correct action there is `kax daemon disable`.
   */
  startedBy: z.enum(["app", "cli", "foreground", "login"]),
  startedAt: Timestamp,
  /**
   * The vendors this daemon can **actually launch** — a registered adapter *and* an executable it can
   * resolve on this machine. It used to be the registered adapters alone, which reported what KAX
   * supports and called it what the machine can run: `vendors claude, codex` on a machine with
   * neither installed, told to someone reading that line to find out why their spawn failed.
   */
  capabilities: z.array(Vendor),
  /**
   * The supported-but-not-launchable remainder, with the reason. Optional so a client built against
   * an older daemon still parses; absent means "nothing missing, or a daemon that does not report
   * this", and never conflicts with `capabilities` because the two are disjoint. See
   * {@link VendorUnavailable}.
   */
  unavailable: z.array(VendorUnavailable).optional(),
  /**
   * The `(vendor, mode)` refinement of `capabilities` — which modes this daemon can actually execute.
   *
   * Optional so a client built against an older daemon still parses; absent means "not advertised",
   * not "none". See {@link MachineCapability}.
   */
  adapters: MachineCapabilitiesField,
  /**
   * The models this machine can start each of its vendors with — the vendor's own list plus any id
   * the user added to `~/.kax/config.json`.
   *
   * Optional, and absent means "not advertised" rather than "none": a daemon that has not yet
   * launched a claude session has harvested nothing, because the list comes from the `initialize`
   * response of a real session rather than from a probe. See {@link MachineModelsField}.
   */
  models: MachineModelsField,
  /**
   * This machine's path rules — drive letters and case folding, or neither.
   *
   * Local as well as remote, and not because a GUI on the same box could not sniff its own OS: it
   * addresses every machine through one `kax://` provider, so "the machine this session is on"
   * has to be answerable the same way for the local daemon as for a relayed one. A single code path
   * that reads the field for remote machines and `navigator.platform` for the local one is the bug
   * with an extra branch, not a fix for it (#33).
   *
   * Optional so a client built against an older daemon still parses; absent means "not advertised",
   * and is answered by {@link usesWindowsPaths} rather than by the reader's own platform.
   */
  pathStyle: PathStyleField,
  /**
   * The source revision this daemon was built from. See {@link DaemonBuild}.
   *
   * Optional, and absent means "this daemon does not say" rather than "no revision": a daemon that
   * predates the field omits it, and so does one built outside a git checkout, which genuinely has
   * no revision to name. A reader must stay silent for both — a diagnostic that fires on *absence*
   * would fire on every release built from a source tarball.
   *
   * **On `daemon.info.result` alone, and that placement is the answer to the local/remote crux.**
   * This message is only ever answered over a *loopback* socket — a relayed client is told
   * outright that `daemon.info` is not answered for it and learns capabilities from `uplink.hello`
   * instead (see `MachineModelsReadCmd`'s note). So a reader that compares this against its own
   * build is comparing two artifacts from the same disk, where disagreement is a mistake. A remote
   * machine running a different build is normal, expected, and by construction cannot reach this
   * field. Nothing was added to `uplink.hello` or `MachineInfo`, deliberately.
   */
  build: DaemonBuild.optional(),
  bindings: z.array(DaemonBindingInfo),
  /**
   * The id this daemon stamps its own work with — **stated, because it cannot be derived.**
   *
   * kaxd calls itself `"local"` until it is bound to a relay, and from its first binding on it
   * renames itself after that binding. A client needs the answer because it files the machine row
   * that every `SessionSummary` has to group under, and getting it wrong synthesizes a second,
   * off-roster machine holding all of this daemon's conversations.
   *
   * **{@link bindings} is not that answer, and the difference is the whole reason this field
   * exists.** That array is recomputed from the live uplink set on every call, because it is what
   * the enrolment UI reads. The stamp is fixed once, at startup, and never re-applied to work
   * already reported. The two therefore disagree for the entire life of a daemon that was enrolled
   * while it was running — which is the ordinary onboarding path, not an edge — and a client
   * deriving identity from `bindings[0]` in that window renames its machine row to a cuid no
   * session on disk carries.
   *
   * Optional so a client built against an older daemon still parses, and so a client reading a
   * daemon that predates it can fall back. Absent means "this daemon does not say", and the reader
   * should keep whatever it already had rather than guess from `bindings`.
   */
  machineId: z.string().optional(),
  /**
   * How many sessions this daemon is **running right now** — the cost, in the user's work, of
   * stopping it.
   *
   * **Why this is on `daemon.info` rather than left to `session.list`.** Restarting a daemon kills
   * every session it owns and nothing adopts them back, so any prompt that offers a restart has to
   * be able to say what that will destroy. The one situation where such a prompt is *mandatory* is
   * also the one where `session.list` is unreachable: when the daemon's protocol minor differs, the
   * handshake is refused with 4426 before a client can ask it anything. `daemon.info` is answered
   * by the **probe**, which never refuses (`crates/kax-cli/src/probe.rs`), so this is the only
   * field that can carry the number into the case that needs it most. See
   * `docs/superpowers/specs/2026-08-29-client-auto-update-design.md` §5.
   *
   * **Running only, never the roster size.** Most sessions in a real roster have `ended` — 26 of 28
   * on the author's machine — so a count that included them would tell a user they were about to
   * lose twenty-six conversations when the true answer was two. A number that overstates the stakes
   * of a destructive action is worse than no number, because it teaches the reader to disbelieve it.
   *
   * Optional, and absent means "this daemon does not say" rather than zero. A daemon predating this
   * field omits it, and a reader must render that as *unknown* and keep its confirmation prompt:
   * treating silence as zero would turn the one case this exists for — an old daemon, which is
   * precisely what an out-of-date daemon is — into a silent, unconfirmed kill of live work.
   */
  activeSessions: z.number().int().nonnegative().optional(),
});
export type DaemonInfoResultMsg = z.infer<typeof DaemonInfoResult>;

/**
 * The answer to `machine.models.read`, and to a `machine.models.write` that succeeded.
 *
 * `models` is **required and may be empty**, unlike the same-named field on
 * `daemon.info.result`. The difference is not an inconsistency: there, absence means "this daemon
 * does not advertise models"; here, the daemon has just been asked directly, so an empty array is a
 * real answer — and since the built-in floor landed it is a *narrow* one, meaning this machine can
 * launch no vendor at all rather than merely that it has run no session.
 *
 * A write is answered with the state *after* the write, so a client never has to re-read to find
 * out what it now has, and two clients editing the same machine converge on what the daemon holds
 * rather than on what each of them sent.
 */
export const MachineModelsResult = z.object({
  type: z.literal("machine.models.result"),
  /** Echoed from the command, so a client can settle the promise it made. */
  requestId: RequestId.optional(),
  models: z.array(MachineModel),
  /**
   * What to send back as `expectedVersion` on the next write of each vendor.
   *
   * Carried on the answer to a **write** as well as to a read, and that is what makes a second edit
   * possible without a second round trip: the token this answer carries already describes the state
   * this answer describes. See {@link MachineModelVersionsField}.
   */
  modelVersions: MachineModelVersionsField,
  /**
   * What became of each vendor's **last** harvest attempt on this machine.
   *
   * This is what makes "the harvest ran and failed" readable as something other than "nothing
   * harvested yet" — the lie `models: []` told on its own, and told for as long as the daemon ran.
   * Optional so an older daemon still parses; see {@link MachineModelHarvestField} for what the
   * two levels of absence mean and why this message carries the field rather than the three
   * advertisement messages.
   */
  harvest: MachineModelHarvestField,
  /**
   * Which model each vendor starts with here when a spawn names none. See
   * {@link MachineModelDefaultsField} for what the two levels of absence mean, and
   * {@link MachineModelDefault} for why the machine rather than the client applies it.
   */
  modelDefaults: MachineModelDefaultsField,
});
export type MachineModelsResultMsg = z.infer<typeof MachineModelsResult>;

/**
 * The answer to `machine.name.read`, and to a `machine.name.write` that succeeded.
 *
 * A write is answered with the state *after* it, for the reason {@link MachineModelsResult} is: a
 * client never re-reads to find out what it now has, and two clients editing one machine converge
 * on what the daemon holds rather than on what each of them sent.
 */
export const MachineNameResult = z.object({
  type: z.literal("machine.name.result"),
  /** Echoed from the command, so a client can settle the promise it made. */
  requestId: RequestId.optional(),
  /**
   * The configured default name, or `null` when this machine advertises none.
   *
   * Not `.min(1)`, for the reason {@link MachineInfo}'s `defaultName` is not: the daemon trims and
   * drops a blank before it gets here, and refusing one at the boundary would fail the whole result
   * -- costing the caller a ten-second timeout in place of a value that already reads as "unset".
   */
  name: z.string().nullable(),
  /**
   * What this box would be called if nothing were configured — the value `kax login --name`
   * defaults to.
   *
   * Carried so the editor can render the fallback as a placeholder without a second round trip, and
   * so it says what would *actually* happen at the next enrolment rather than guessing from the
   * client's own hostname, which on a remote machine is somebody else's.
   */
  hostname: z.string(),
  /** What to send back as `expectedVersion` on the next write. See {@link MachineModelVersion}. */
  version: z.string(),
});
export type MachineNameResultMsg = z.infer<typeof MachineNameResult>;

/**
 * The answer to `machine.providers.read`, and to a `machine.providers.write` that succeeded.
 *
 * **Everything the Providers page renders, from one reading of the machine.** `providers` is the
 * auth half; `models` and `harvest` are the model half and carry exactly the meaning they carry on
 * {@link MachineModelsResult} — `harvest` absent means *this daemon does not report harvest state*,
 * a vendor absent from a present array means no harvest of it has been attempted, and a vendor
 * present with a non-`ok` outcome is a failure that must not be rendered as "nothing yet".
 *
 * **No secret is on this frame.** {@link ProviderProfile} has no `token` field at all; a profile
 * reports only whether one is stored. A write is answered with the state after it, so a client
 * never re-reads and two clients editing one machine converge on what the daemon holds.
 */
export const MachineProvidersResult = z.object({
  type: z.literal("machine.providers.result"),
  /** Echoed from the command, so a client can settle the promise it made. */
  requestId: RequestId.optional(),
  /** One entry per vendor this daemon knows about, configured or not. */
  providers: z.array(MachineProvider),
  models: z.array(MachineModel),
  harvest: MachineModelHarvestField,
  /**
   * The same tokens {@link MachineModelsResult} carries, and carried here for the reason the whole
   * message exists: the Providers page reads through *this* command, so this is where the page gets
   * the token it must send back with a `machine.models.write`.
   */
  modelVersions: MachineModelVersionsField,
  /**
   * What to send back as `expectedVersion` on the next {@link MachineProvidersWriteCmd} (#419).
   *
   * Carried on this message alone, because this is the only one that carries `providers` — a token
   * without the configuration it describes would be a licence with nothing to check it against.
   * See {@link MachineProviderVersionsField}.
   */
  providerVersions: MachineProviderVersionsField,
  /**
   * Which model each vendor starts with here when a spawn names none. See
   * {@link MachineModelDefaultsField} for what the two levels of absence mean, and
   * {@link MachineModelDefault} for why the machine rather than the client applies it.
   */
  modelDefaults: MachineModelDefaultsField,
});
export type MachineProvidersResultMsg = z.infer<typeof MachineProvidersResult>;

/**
 * **What one profile's endpoint says it serves** — the answer to
 * `MachineProviderModelsDiscoverCmd`, and nothing more than that.
 *
 * # This is a report, not a validation, and not a write
 *
 * `modelIds` is *what the endpoint listed*. It is not a promise that any of them works and not a
 * claim that an id missing from it does not: `set_model` answers success for `no-such-model-xyz`
 * and only the turn fails, and an aggregating proxy may route an id it never advertised. The
 * Providers page already carries that sentence for the harvest ("Nothing here has been checked
 * against the endpoint above") and carries it for this too.
 *
 * **Nothing has been stored when this arrives.** Discovery is read-only by construction: a client
 * that wants to keep these ids sends an ordinary {@link MachineProvidersWriteCmd} with them, under
 * `expectedVersion`. So the compare-and-swap of #419 stays the *only* writer of a profile, and a
 * failed or refused fetch cannot leave a partial list behind — there is no partial state to leave.
 *
 * # No credential is on this frame, and none could be
 *
 * The token authenticated the request inside the daemon and has no field here. `endpoint` goes
 * through the same `redactEndpoint` every other endpoint leaving a daemon does, so a base URL
 * carrying `user:pass@` or a signed query cannot arrive intact — this frame crosses a relay and
 * lands in a DOM.
 *
 * A **failure** is not this message. It is the ordinary out-of-band `session.event{kind: "error"}`
 * with the daemon's own sentence, exactly as a refused provider write is, so a client has one place
 * to render "that did not work" and no way to mistake an empty `modelIds` for one.
 */
export const MachineProviderModelsDiscovered = z.object({
  type: z.literal("machine.providers.discovered"),
  /** Echoed from the command, so a client can settle the promise it made. */
  requestId: RequestId.optional(),
  vendor: Vendor,
  /** Which profile was asked. Echoed so a page with several can attribute the answer. */
  profileId: z.string().min(1),
  /**
   * The URL that was asked, **redacted**, so a person can see where their credential went.
   *
   * The model-list URL rather than the profile's base URL — they differ by the `/v1/models` the
   * daemon appends, and showing the base would hide the one part of this a reader might want to
   * check against their gateway's own logs.
   */
  endpoint: z.string().min(1),
  /** The ids the endpoint named, in the order it named them, deduplicated. */
  modelIds: z.array(z.string().min(1)),
  /**
   * How many ids the endpoint named **before** KAX's cap and safety filter.
   *
   * Present so a truncated answer says so instead of quietly looking complete: a profile may hold
   * `MAX_MODELS_PER_PROFILE` ids, and an aggregator with hundreds is not hypothetical. Equal to
   * `modelIds.length` in the ordinary case.
   */
  reported: z.number().int().nonnegative(),
});
export type MachineProviderModelsDiscoveredMsg = z.infer<typeof MachineProviderModelsDiscovered>;

/**
 * The daemon's answer to `daemon.challenge` (#995 §1): `proof` is base64
 * `HMAC-SHA256(key = UTF-8 loopback token, message = "kax-daemon-identity:v1:<port>:<nonce>")`.
 * Only a process holding the token from `daemon.lock` can produce it, so a client checks it before
 * it hands the token over. `nonce` echoes the client's.
 */
export const DaemonChallengeResult = z.object({
  type: z.literal("daemon.challenge.result"),
  nonce: z.string().min(1),
  proof: z.string().min(1),
});
export type DaemonChallengeResultMsg = z.infer<typeof DaemonChallengeResult>;

/**
 * What a daemon sends in place of `nonce`, `stateDir` and `logFile` on a `daemon.info.result`
 * answered **before** authentication (#995 §1). The fields stay required so an older client's strict
 * decode still accepts the message; an authenticated `daemon.info` carries the real values.
 *
 * Mirrored by `DAEMON_INFO_REDACTED` in `crates/kax-protocol/src/lib.rs`.
 */
export const DAEMON_INFO_REDACTED = "(redacted before authentication)";

export const DaemonShutdownAck = z.object({
  type: z.literal("daemon.shutdown.ack"),
  /** False when the daemon declined, with `reason` saying why (e.g. sessions still running). */
  accepted: z.boolean(),
  reason: z.string().min(1).optional(),
});
export type DaemonShutdownAckMsg = z.infer<typeof DaemonShutdownAck>;

/**
 * The daemon is refusing this connection because the client declared an incompatible protocol
 * version. Sent immediately before the socket is closed with
 * {@link PROTOCOL_MISMATCH_CLOSE_CODE}, so the refusal survives both a client that reads events and
 * one that only watches close codes.
 *
 * Carries **both** versions and the remediation, because the whole point of the gate is that the
 * failure names itself instead of surfacing later as an unrelated symptom.
 */
export const DaemonProtocolMismatch = z.object({
  type: z.literal("daemon.protocol.mismatch"),
  /** What the daemon speaks. */
  daemonVersion: z.string().min(1),
  /** What the client said it speaks, echoed back so a log line is self-contained. */
  clientVersion: z.string().min(1),
  /** Human-readable, names both versions and the rule that was applied. */
  reason: z.string().min(1),
  /** What to do about it. */
  hint: z.string().min(1),
});
export type DaemonProtocolMismatchMsg = z.infer<typeof DaemonProtocolMismatch>;

/** Acknowledges a `request.cancel`. `outcome: "unknown"` means nothing was in flight under that
 *  `requestId` — the work had already finished, or never started. Sent either way so a caller
 *  never waits on a cancel that raced its own result. */
export const RequestCancelled = z.object({
  type: z.literal("request.cancelled"),
  requestId: RequestId,
  machineId: MachineId.optional(),
  outcome: z.enum(["cancelled", "unknown"]),
  reason: z.string().optional(),
});
export type RequestCancelledMsg = z.infer<typeof RequestCancelled>;

/** The adapter accepted this input; logging a user_message alone does not prove delivery. */
export const SessionInputAccepted = z.object({
  type: z.literal("session.inputAccepted"),
  sessionId: SessionId,
  clientMsgId: ClientMsgId,
  /** False means delivery succeeded but crash-recovery state could not be saved. */
  recoverySaved: z.boolean().optional(),
});
export type SessionInputAcceptedMsg = z.infer<typeof SessionInputAccepted>;

/**
 * Daemon answer to `session.peer.send` (#2063). Fire-and-forget: carries only whether the fork or
 * queued write was accepted (plus `forkedSessionId` for fork mode and the resulting `hop`), never
 * the target session's reply.
 */
export const SessionPeerResult = z.object({
  type: z.literal("session.peer.result"),
  requestId: z.string().min(1),
  sessionId: SessionId,
  targetSessionId: SessionId,
  mode: SessionPeerMode,
  ok: z.boolean(),
  forkedSessionId: SessionId.optional(),
  hop: z.number().int().nonnegative().optional(),
  error: z.string().optional(),
});
export type SessionPeerResultMsg = z.infer<typeof SessionPeerResult>;

export const DaemonEvent = z.discriminatedUnion("type", [
  DaemonInfoResult,
  DaemonShutdownAck,
  // Additive (#995 §1): only a client that sent `daemon.challenge` expects it.
  DaemonChallengeResult,
  MachineModelsResult,
  // Additive, and safe to drop for the reason the discovery result is: an older client never sent
  // the command that produces it.
  MachineNameResult,
  // Additive (#1382), and safe to drop: an older client never sent the command that produces it.
  ProjectVetFoldersResult,
  MachineProvidersResult,
  // Additive: an older client drops what it cannot parse, which is exactly right here — it never
  // sent the command that produces this.
  MachineProviderModelsDiscovered,
  SessionEvent,
  SessionInputAccepted,
  SessionPeerResult,
  SessionContextResult,
  MachineProviderAccountsResult,
  SessionListResult,
  SessionLifecycle,
  Presence,
  // Additive, and safe to drop: a client built before mentions existed never renders a badge, and
  // the held message itself still arrives as an ordinary `user_message` it can read.
  MentionState,
  // Additive, and safe to drop for the same reason: a client built before queueing never sets
  // `queueWhenBusy`, so a daemon has nothing of its to queue and this says nothing about it.
  QueueState,
  // Additive, and safe to drop: a client built before the `/` menu types a command into the
  // message like any other text, which is what it did before this event existed. What it loses is
  // the menu, not the ability to run anything.
  SessionCommands,
  // Additive: only ever sent in answer to a `commands.list` this client asked for.
  CommandsListResult,
  Turn,
  // The terminal channel of `pty` mode — its own stream, never `session.event` (I4).
  PtySnapshot,
  PtyOutput,
  // Broadcast, unlike the two above: it is what a chat-only view uses instead of subscribing.
  PtyActivity,
  // The shell terminal's own stream. Never `pty.*` with an absent session id: a shell's activity must
  // not be able to enter session bookkeeping, and a message that could name either object would.
  ReplyCommandState,
  ReplyCommandError,
  ShellOpened,
  ShellListResult,
  ShellSnapshot,
  ShellOutput,
  ShellActivity,
  ShellWriter,
  ShellClosed,
  ShellError,
  ProjectListResult,
  ProjectInspectResult,
  ProjectLifecycle,
  WorktreeListResult,
  WorktreeLifecycle,
  WorktreeStatusEvent,
  FsListDirResult,
  FsRootsResult,
  FsStatResult,
  FsReadFileResult,
  FsWriteFileResult,
  FsMkdirResult,
  FsDeleteResult,
  FsRenameResult,
  FsOpenNativeResult,
  // Additive: a client that predates it drops what it cannot parse, and a daemon whose reply
  // is dropped has already done the work — which is why the client's coverage report treats a
  // machine that never answers as "did not search" rather than as "found nothing".
  SessionSearchResult,
  // Additive for the same reason, and with the same asymmetry: a client that predates it drops
  // the reply, and a daemon whose reply is dropped has already read the file.
  SessionHistoryResult,
  SessionRoundsResult,
  // Additive (#1027): only a client that asked for an export receives one.
  SessionBranchExportResult,
  SessionRewindResult,
  // Additive for the same reason: a window of a shell's output nobody asked for is dropped.
  SessionTaskOutputResult,
  // Additive, and by the same argument: a git summary, a diff or a remote nobody asked for is
  // dropped, and a client that asked and got nothing learns from its own deadline that this
  // machine cannot read git info — which only matters if the machine's daemon predates it.
  VcsSummaryResult,
  VcsDiffResult,
  VcsRemoteResult,
  VcsStatusResult,
  DaemonProtocolMismatch,
  RequestCancelled,
  // Additive, and safe to drop: a client built before the plugin system existed never asked
  // for a plugin roster and never issues a `plugin.call`, so it has nothing to render these on.
  MachinePluginsResult,
  MachinePluginsConfigResult,
  PluginResult,
  PluginError,
  PluginEvent,
  MachineNodeResult,
  // Additive, and safe to drop: an older client never asks for computer use.
  MachineComputerUseResult,
  // Additive (#1380), and safe to drop: an older client never sent the commands that produce them.
  MachineEnvironmentResult,
  MachineEnvironmentFixResult,
  MachineCodexDaemonResult,
  MachineProviderCliPlan,
  MachineProviderCliOutput,
  MachineProviderCliUpdated,
  // Additive (#1001): a client that predates prompt enhancement never asked for either.
  MachinePromptEnhancementResult,
  PromptEnhanceResult,
  // Daemon -> client bulk payload on a text-only transport; see BinaryEnvelope.
  BinaryEnvelope,
]);
export type DaemonEventMsg = z.infer<typeof DaemonEvent>;
