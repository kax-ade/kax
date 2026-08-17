import type { Vendor, McpServerConfig, SessionMode } from "@cadre/protocol";
import type { AdapterAvailability } from "./internal/availability.js";

/**
 * Re-exported, not redeclared: `NormalizedEvent` is owned by `@cadre/adapter`, because the client's
 * in-page archive reader produces it in the browser. A second declaration here would be a second
 * contract to drift against.
 */
export type { NormalizedEvent } from "@cadre/adapter/normalize";
import type { NormalizedEvent } from "@cadre/adapter/normalize";

export interface AdapterCapabilities {
  interactiveApprovals: boolean;
  /**
   * How this adapter executes a conversation (design §3). Absent means `sdk`, which every adapter
   * shipped today is.
   *
   * The daemon reads this to decide whether a requested mode is a legal rebind destination. Without
   * it a `mode: "pty"` rebind would restart the `sdk` adapter and record `pty` — a summary and a
   * durable binding row that disagree with the process actually running.
   */
  mode?: SessionMode;
}

export interface SpawnOptions {
  cwd: string;
  args?: Record<string, unknown>;
  /**
   * The binding's model (design §2), vendor-neutral. Each adapter maps it to its own option.
   *
   * Separate from `args` so the daemon can reason about it — the rebind tier depends on whether the
   * model changed — while `args` stays the untyped passthrough for vendor-specific keys.
   */
  model?: string;
  /**
   * Extra environment for the agent process, merged **over** the daemon's own. This is how a
   * per-conversation endpoint reaches the vendor: the daemon turns `BindingSpec.endpoint` into the
   * variable that vendor reads (`endpointEnv`) and folds it in here.
   */
  env?: Record<string, string>;
  /** Per-conversation MCP servers, by name. */
  mcpServers?: Record<string, McpServerConfig>;
  /**
   * Terminal size for a `pty` binding (design §7.3). Ignored by every other mode.
   *
   * Typed here for the same reason `model` is: the daemon reasons about it — a size change is a
   * rebind — so it cannot live only in the untyped `args` passthrough.
   */
  cols?: number;
  rows?: number;
}

/**
 * The byte channel of a PTY-backed session (design §7.2).
 *
 * Deliberately not part of `events`: invariant I4 says the normalized log has exactly one writer per
 * mode, and in `pty` mode that writer is the transcript tail. Terminal bytes are a *display*
 * channel, so they travel beside the log rather than inside it.
 *
 * Deliberately byte-shaped. `resize` stays **optional** — a fake or a replay channel is free not to
 * offer one, and a caller learns which it holds by asking rather than by being refused a layer
 * above — but it is no longer the thing that separates an agent binding from a shell. §7.3 used to
 * fix an agent PTY's size at creation and have every viewer letterbox against it, so a size change
 * there was a new binding priced as a restart; `pty.resize` retires that. Both real channels
 * implement it now, and who may call it is the daemon's decision rather than the channel's.
 */
export interface PtyChannel {
  /**
   * The current size. On a channel that implements {@link PtyChannel.resize} these follow it, so a
   * consumer must read them rather than cache them — which is now every real channel.
   */
  readonly cols: number;
  readonly rows: number;
  /** The PTY child's process id, so a daemon can record which processes it owns (§2.2). */
  readonly pid: number;
  /** Subscribe to terminal output. Returns an unsubscribe. */
  onData(listener: (chunk: Uint8Array) => void): () => void;
  /** Keystrokes for the terminal. Raw bytes: a client may send a partial UTF-8 sequence. */
  write(data: Uint8Array): void;
  /**
   * Stop reading the PTY master, so the child blocks on its next write.
   *
   * This is the **only** honest answer to a slow consumer on a byte stream: there is no `seq` to
   * re-request, so a daemon that cannot keep up has to choose between buffering without bound and
   * dropping bytes it can never replace. Pausing pushes the choice back to where a slow terminal
   * normally pushes it — the program producing the output, which is exactly what happens to `cat` on
   * a 300-baud line. Nothing is lost and nothing is buffered.
   *
   * Optional because a channel is free not to offer it (a fake, a replay), and a daemon that finds it
   * absent falls back to bounding its own buffer instead. Idempotent: pausing a paused channel is a
   * no-op, which matters because the caller re-checks pressure on a timer.
   */
  pause?(): void;
  /** Resume reading after {@link pause}. Idempotent, and safe on a channel that was never paused. */
  resume?(): void;
  /**
   * Change the terminal's size, which the child learns as `SIGWINCH`.
   *
   * A caller must still treat its absence as "this terminal does not resize" rather than as an error
   * to report: a channel is free not to offer one, and asking is how that is discovered.
   */
  resize?(cols: number, rows: number): void;
}

/**
 * Who made an approval decision, for an adapter that can put it somewhere the vendor sees.
 *
 * Only `pty` mode uses it today: a `PreToolUse` hook's `permissionDecisionReason` is shown in the
 * TUI **and** handed to the model verbatim, so a denial can say who refused it instead of arriving
 * as an anonymous block. The SDK adapters ignore it — their deny message is not a channel anyone
 * reads back — which is why it is optional rather than required of every implementation.
 *
 * The daemon is the only honest source: it holds the connection identity (`identityOf`), which is
 * relay-stamped over a binding. An adapter must treat these strings as untrusted display text; see
 * `describeDecider` in `pty/session-approvals.ts` for what that costs.
 */
export interface ApprovalDecider {
  userId: string;
  name: string;
}

export interface AgentSession {
  readonly events: AsyncIterable<NormalizedEvent>;
  send(text: string): Promise<void>;
  respondPermission(
    requestId: string,
    decision: "allow" | "deny",
    scope: "once" | "session",
    by?: ApprovalDecider,
  ): Promise<void>;
  /**
   * Whether `scope: "session"` means anything to this agent — i.e. whether an "allow, and stop
   * asking" really persists a rule for the rest of the session.
   *
   * **Absent means no, and the daemon refuses the request rather than downgrading it.** Only one
   * adapter can do this: `codex-app-server` maps the scope onto the vendor's own
   * `acceptForSession`. The Claude SDK's `canUseTool` has no equivalent, and neither does the
   * `PreToolUse` hook the `pty` adapter gates on — its measured output schema is
   * `permissionDecision`, `permissionDecisionReason`, `updatedInput`, `additionalContext`, and
   * nothing that persists anything ("allow for this session" lives on `PermissionRequest`'s
   * `updatedPermissions`, an event disqualified for the reasons in `pty/approval-hook.ts`).
   *
   * The alternative to refusing was a daemon-side memo, and it is worse than it sounds. The vendor's
   * own "don't ask again" is a *rule* — a tool plus a command prefix or a path pattern — and none of
   * that is reconstructable from a hook payload. A memo keyed on the tool name would turn one
   * approved `Bash(npm test)` into a standing allow for `Bash(rm -rf /)`; keyed on the exact input
   * it would match almost nothing and honour the scope in name only. So the honest answer is to say
   * the capability is absent, and the daemon's job is to say so out loud instead of accepting a
   * decision whose recorded `scope` would then be a claim about something that never happened.
   *
   * Read from the live session rather than advertised on the adapter, for the same reason
   * `setModel` is: a capability the running process does not have must not be claimable.
   */
  readonly sessionScopedApprovals?: boolean;
  stop(): Promise<void>;
  /**
   * Change the model without restarting the process — the T0 tier of a rebind (design §4.1).
   *
   * **Optional on purpose, and its absence is load-bearing.** An adapter that cannot do this makes a
   * model change cost T1 (a native-resume restart), which the daemon must report to the caller
   * rather than perform silently. So the daemon reads presence of this method as the capability;
   * there is no separate advertisement that could disagree with it.
   */
  setModel?(model: string): Promise<void>;
  /**
   * Stop the turn in progress without ending the session — §4.2's "explicitly interrupts".
   *
   * Optional: `stop()` already interrupts on its way out, so a T1 rebind never needs this. A T0
   * leaves the process running, which is the case that does.
   */
  interrupt?(): Promise<void>;
  /** The vendor's own session/thread id, if the adapter can surface one (e.g. the
   * Codex thread id). The daemon claims these for discovery dedup. */
  readonly vendorSessionId?: string;
  /** Consumed byte offset of a file-tailing session, so the daemon can evict an
   * idle mirror's tailer and resume it later without re-emitting seen lines. */
  tailOffset?(): number;
  /**
   * The terminal channel, present exactly when this session runs under a PTY.
   *
   * Read as the capability, like `setModel`: presence *is* the advertisement, so there is nothing
   * that could claim a channel the running process does not have.
   */
  readonly pty?: PtyChannel;
}

export interface AgentAdapter {
  readonly id: string;
  readonly vendor: Vendor;
  readonly capabilities: AdapterCapabilities;
  start(opts: SpawnOptions): Promise<AgentSession>;
  /**
   * Whether the program this adapter drives can be launched here, and why not when it cannot.
   *
   * Being registered says CADRE *supports* a vendor; this says the machine can *run* it. Nothing else
   * can: a registry built at boot has no idea whether `claude` is installed, and the daemon used to
   * advertise the two as the same fact — `vendors claude, codex` on a machine with neither.
   *
   * **Optional, and its absence means "unknown" rather than "unavailable".** An adapter that spawns
   * no vendor program (a fake, a transcript tailer) has nothing to probe, and a registry must not
   * turn silence into a refusal to advertise. Cheap enough to call per advertisement — see
   * `createAvailabilityProbe` in `internal/availability.ts`, which every real implementation is
   * built from.
   */
  probe?(): AdapterAvailability;
}
