import { randomUUID } from "node:crypto";
import { isElevated as defaultIsElevated, spawnShell, type ShellHandle, type SpawnShellOptions } from "../adapter/index.js";
import type {
  ClientCommandMsg, DaemonEventMsg, Role, ShellClosedReasonMsg, ShellInfoMsg,
} from "@cadre/protocol";
import { DEFAULT_SHELL_COLS, DEFAULT_SHELL_ROWS } from "@cadre/protocol";
import type { ReplyContext } from "@cadre/transport";
import { PtyBridge, decodePtyInput } from "../pty/bridge.js";
import { DEFAULT_SHELL_RING_AGE_MS } from "../pty/ring.js";
import { authorizeShell, ownsTerminal, shellDenial, type ShellRequester } from "./authorizer.js";
import type { ShellProcessRegistry } from "./registry.js";

/**
 * Plain shell terminals, as `cadred` owns them
 * (`docs/superpowers/specs/2026-08-12-plain-shell-terminal-design.md`).
 *
 * A terminal here is a **panel**, not a session: it has its own cwd, it resizes, several exist per
 * project, entering one costs nothing, and it is attached to no conversation. What it reuses is the
 * byte path — {@link PtyBridge}'s ring, coalescing, backpressure and binary frames — because forking
 * those would double three subtle mechanisms for nothing. What it does **not** reuse is anything
 * session-shaped: not the turn lease, not `session.event`, not the relay's per-session key
 * lifecycle.
 *
 * ## Why this is a separate manager
 *
 * Because every operation on it is authorized against a different question than a session's, and
 * mixing the two would put a `sessionId`-shaped hole in the middle of it. `SessionManager` keys
 * terminals, roles, presence and turns by session; a shell has no session, so every one of those
 * lookups would receive `undefined` — and `undefined` is a key, which is how two terminals end up
 * sharing one entry.
 *
 * ## Authorization is the feature
 *
 * Every handler below starts with the same two calls — {@link authorizeShell} for "may this caller
 * have terminals at all" and {@link ownsTerminal} for "may it have *this* one" — and so does
 * {@link broadcast}, because §4 is explicit that **authorization also governs broadcast selection**:
 * omitting a terminal from a client's UI is not a boundary. There is deliberately no path that
 * reaches a terminal having checked only one of the two, and no event about a terminal leaves this
 * class through a global handler that would fan it out to every connection.
 */

/** Per-principal ceiling. Eight panels is more than anyone drives; past that it is a leak or a loop. */
export const DEFAULT_MAX_SHELLS_PER_PRINCIPAL = 8;
/** Per-project ceiling, so one checkout cannot spend the whole per-principal budget. */
export const DEFAULT_MAX_SHELLS_PER_PROJECT = 4;
/**
 * Global ceiling, and the one that is not redundant.
 *
 * Individually bounded rings are collectively unbounded (§5), and each shell is also a process,
 * descriptors, timers and a queue. With relay sharing this daemon can hold terminals for more than
 * one principal, so a per-principal cap alone multiplies by however many principals exist.
 */
export const DEFAULT_MAX_SHELLS_GLOBAL = 16;
/** Opens allowed per principal inside {@link DEFAULT_SHELL_OPEN_WINDOW_MS}. */
export const DEFAULT_SHELL_OPEN_BURST = 10;
export const DEFAULT_SHELL_OPEN_WINDOW_MS = 10_000;

export interface ShellLimits {
  perPrincipal: number;
  perProject: number;
  global: number;
  openBurst: number;
  openWindowMs: number;
}

interface Terminal {
  terminalId: string;
  /**
   * The authenticated principal this terminal belongs to — **not** the connection that opened it.
   *
   * §4: a connection is ephemeral, panels are hidden rather than closed, and a terminal must survive
   * a reload. Keying ownership by connection would close it on every window refresh; keying it by
   * nothing would leave an orphan nobody can control.
   */
  ownerUserId: string;
  cwd: string;
  projectId?: string;
  shell: string;
  createdAt: string;
  bridge: PtyBridge;
  handle: ShellHandle;
  /** The one connection that may write and resize (§6). Undefined when nobody holds the keyboard. */
  controller?: string;
  closing: boolean;
}

export interface ShellManagerDeps {
  /**
   * This caller's role on this machine. Injected because the answer belongs to whoever composed the
   * daemon (`cli/src/host.ts` reads it from the share table), and because it must be answerable
   * *independently of locality* — see {@link authorizeShell}.
   */
  roleFor: (requester: ShellRequester) => Role | undefined;
  isElevated?: () => boolean;
  spawn?: (options: SpawnShellOptions) => ShellHandle;
  newId?: () => string;
  now?: () => string;
  nowMs?: () => number;
  scheduleTimeout?: (cb: () => void, ms: number) => () => void;
  /** Where a shell starts when the caller names a project rather than a directory. */
  cwdForProject?: (projectId: string) => string | undefined;
  /** Where a shell starts when the caller names neither. */
  defaultCwd?: () => string;
  limits?: Partial<ShellLimits>;
  registry?: ShellProcessRegistry;
  /**
   * A terminal has been torn down, **after** its ring was cleared and its process killed.
   *
   * `retainedBytes` is the point of it: §7 requires the ring to be cleared on close and on
   * revocation, and without a number to read that requirement is a claim about this process's heap
   * that nothing outside can check. A composition root can log the lifecycle from here; a test can
   * assert the clear actually happened.
   */
  onRetired?: (info: { terminalId: string; reason: ShellClosedReasonMsg; retainedBytes: number }) => void;
  ringBytes?: number;
  ringMaxAgeMs?: number;
  coalesceMs?: number;
  idleDebounceMs?: number;
  highWaterBytes?: number;
  subscriberLimitBytes?: number;
}

/** A connection that has been authorized at least once, and can therefore be told about terminals. */
interface Viewer {
  requester: ShellRequester;
  reply: (event: DaemonEventMsg) => void;
}

type ShellCommand = Extract<ClientCommandMsg, { type: `shell.${string}` }>;

export function isShellCommand(command: ClientCommandMsg): command is ShellCommand {
  return command.type.startsWith("shell.");
}

export class ShellManager {
  private readonly terminals = new Map<string, Terminal>();
  private readonly viewers = new Map<string, Viewer>();
  /** Open timestamps per principal, for the rate limit. Pruned on use, never on a timer. */
  private readonly opens = new Map<string, number[]>();
  private readonly limits: ShellLimits;
  private readonly deps: ShellManagerDeps;
  private readonly isElevated: () => boolean;
  private readonly spawn: (options: SpawnShellOptions) => ShellHandle;
  private readonly newId: () => string;
  private readonly now: () => string;
  private readonly nowMs: () => number;
  private stopped = false;

  constructor(deps: ShellManagerDeps) {
    this.deps = deps;
    this.limits = {
      perPrincipal: deps.limits?.perPrincipal ?? DEFAULT_MAX_SHELLS_PER_PRINCIPAL,
      perProject: deps.limits?.perProject ?? DEFAULT_MAX_SHELLS_PER_PROJECT,
      global: deps.limits?.global ?? DEFAULT_MAX_SHELLS_GLOBAL,
      openBurst: deps.limits?.openBurst ?? DEFAULT_SHELL_OPEN_BURST,
      openWindowMs: deps.limits?.openWindowMs ?? DEFAULT_SHELL_OPEN_WINDOW_MS,
    };
    this.isElevated = deps.isElevated ?? (() => defaultIsElevated());
    this.spawn = deps.spawn ?? ((options) => spawnShell(options));
    this.newId = deps.newId ?? (() => randomUUID());
    this.now = deps.now ?? (() => new Date().toISOString());
    this.nowMs = deps.nowMs ?? (() => Date.now());
  }

  /** Live terminals, for diagnostics and tests. Never a client-facing list — that one is authorized. */
  get count(): number {
    return this.terminals.size;
  }

  handle(command: ClientCommandMsg, ctx: ReplyContext): void {
    if (!isShellCommand(command)) return;
    switch (command.type) {
      case "shell.open": return this.open(command, ctx);
      case "shell.list": return this.list(command, ctx);
      case "shell.attach": return this.attach(command, ctx);
      case "shell.detach": return this.detach(command, ctx);
      case "shell.input": return this.input(command, ctx);
      case "shell.resize": return this.resize(command, ctx);
      case "shell.snapshot": return this.snapshot(command, ctx);
      case "shell.claim": return this.claim(command, ctx);
      case "shell.close": return this.close(command, ctx);
    }
  }

  /**
   * Resolve the caller, register it as a viewer, and hand back the principal — or refuse.
   *
   * The single door. Every handler goes through it, which is what makes "authorize every operation"
   * checkable by reading this file rather than by remembering to.
   */
  private principalFor(ctx: ReplyContext, requestId?: string, terminalId?: string): string | undefined {
    const requester = requesterOf(ctx);
    const decision = authorizeShell(requester, { roleFor: this.deps.roleFor, isElevated: this.isElevated });
    if (!decision.allowed) {
      // Refused callers are never registered as viewers, so nothing this daemon broadcasts later can
      // reach them even if their role changes underneath a live connection.
      this.viewers.delete(ctx.connectionId);
      this.replyError(ctx, decision.message, requestId, terminalId);
      return undefined;
    }
    this.viewers.set(ctx.connectionId, { requester, reply: ctx.reply.bind(ctx) });
    return decision.principal;
  }

  /**
   * The terminal this command names, if this principal may have it.
   *
   * "No such terminal" for both the missing case and the not-yours case, from {@link shellDenial}:
   * a caller that can tell them apart can enumerate other principals' terminals by id.
   */
  private terminalFor(principal: string, terminalId: string, ctx: ReplyContext): Terminal | undefined {
    const terminal = this.terminals.get(terminalId);
    if (terminal === undefined || !ownsTerminal(principal, terminal)) {
      this.replyError(ctx, shellDenial("not-owner").message, undefined, terminalId);
      return undefined;
    }
    return terminal;
  }

  private open(command: Extract<ShellCommand, { type: "shell.open" }>, ctx: ReplyContext): void {
    const principal = this.principalFor(ctx, command.requestId);
    if (principal === undefined) return;
    if (this.stopped) {
      this.replyError(ctx, "this daemon is shutting down", command.requestId);
      return;
    }
    /**
     * **Everything from here to the spawn is synchronous, and that is how the limits are atomic.**
     *
     * §5 asks for caps "enforced atomically against concurrent opens". Node gives that for free only
     * as long as no `await` sits between counting and reserving: two `shell.open` frames arriving in
     * one socket read are dispatched one after the other on the same tick, so a count taken here is
     * still true when the terminal is inserted below. An asynchronous cwd resolution or an async
     * spawn would open exactly the window this ordering closes — which is why `cwdForProject` is a
     * synchronous lookup and `spawnShell` is a synchronous call.
     */
    const refusal = this.limitRefusal(principal, command.projectId);
    if (refusal !== undefined) {
      this.replyError(ctx, refusal, command.requestId);
      return;
    }
    /**
     * A named project has to **be** one.
     *
     * `projectId` is what the per-project cap counts against, and it arrives from the client — so an
     * unchecked one is a cap a caller opts out of by inventing a project per terminal. Resolving it
     * against the daemon's own project list is what makes the association daemon-derived: a project
     * this daemon does not have is refused rather than counted.
     *
     * `cwd` is deliberately *not* validated the same way. A shell can `cd` anywhere its OS user can
     * reach the moment it starts, so a containment check on the starting directory would be theatre
     * — see §4 on what a shell does and does not add.
     */
    let projectCwd: string | undefined;
    if (command.projectId !== undefined) {
      projectCwd = this.deps.cwdForProject?.(command.projectId);
      if (projectCwd === undefined) {
        this.replyError(ctx, `this daemon has no project ${command.projectId}`, command.requestId);
        return;
      }
    }
    const cwd = command.cwd ?? projectCwd ?? this.deps.defaultCwd?.() ?? process.cwd();
    const cols = command.cols ?? DEFAULT_SHELL_COLS;
    const rows = command.rows ?? DEFAULT_SHELL_ROWS;
    // Minted here and never reused, not even after this terminal is closed: §7 requires that a
    // terminal id is never reused across principals, and the cheapest way to guarantee that is never
    // to reuse one at all.
    const terminalId = this.newId();
    // Recorded **before** the spawn, so a failing one still costs a rate token. Counting only
    // successes would leave the one case with no other bound at all uncapped: a caller whose every
    // open fails (a cwd that does not exist, a missing `node-pty`) adds nothing to `terminals`, so
    // no count cap engages, and it can ask as fast as the socket allows.
    this.opens.set(principal, [...(this.opens.get(principal) ?? []), this.nowMs()]);
    let handle: ShellHandle;
    try {
      handle = this.spawn({ cwd, cols, rows });
    } catch (err) {
      // A missing `node-pty`, a cwd that does not exist, a shell that is not executable. Reported
      // rather than thrown: the caller asked for a panel and gets a refusal it can render.
      this.replyError(ctx, `could not start a terminal: ${err instanceof Error ? err.message : String(err)}`, command.requestId);
      return;
    }
    const terminal: Terminal = {
      terminalId,
      ownerUserId: principal,
      cwd,
      ...(command.projectId === undefined ? {} : { projectId: command.projectId }),
      shell: handle.shell,
      createdAt: this.now(),
      bridge: new PtyBridge({ kind: "shell", terminalId }, handle.channel, {
        ...(this.deps.ringBytes === undefined ? {} : { ringBytes: this.deps.ringBytes }),
        // Bounded by age as well as bytes, because this ring holds shell output and shell output
        // routinely contains a printed token or a credentialed remote (§7).
        ringMaxAgeMs: this.deps.ringMaxAgeMs ?? DEFAULT_SHELL_RING_AGE_MS,
        ...(this.deps.coalesceMs === undefined ? {} : { coalesceMs: this.deps.coalesceMs }),
        ...(this.deps.idleDebounceMs === undefined ? {} : { idleDebounceMs: this.deps.idleDebounceMs }),
        ...(this.deps.highWaterBytes === undefined ? {} : { highWaterBytes: this.deps.highWaterBytes }),
        ...(this.deps.subscriberLimitBytes === undefined ? {} : { subscriberLimitBytes: this.deps.subscriberLimitBytes }),
        ...(this.deps.scheduleTimeout === undefined ? {} : { scheduleTimeout: this.deps.scheduleTimeout }),
        ...(this.deps.nowMs === undefined ? {} : { ringNow: this.deps.nowMs }),
        now: this.now,
        // Straight to this terminal's authorized viewers. Never through a global event handler: that
        // is the fan-out that would put one principal's terminal activity on every connection.
        onActivity: (activity) => { this.broadcast(terminal, activity); },
      }),
      handle,
      // The opener holds the keyboard. Explicit rather than "whoever writes first" (§6), and it is a
      // *connection*, unlike ownership: the keyboard is about which view is being typed into.
      controller: ctx.connectionId,
      closing: false,
    };
    this.terminals.set(terminalId, terminal);
    this.deps.registry?.add({
      terminalId, pid: handle.pid, image: handle.shell, startedAt: terminal.createdAt,
    });
    handle.onExit((event) => {
      // Natural exit reaps exactly the way an explicit close does (§5), including clearing the ring.
      this.retire(terminal, "exited", event.exitCode);
    });
    ctx.reply({
      type: "shell.opened",
      ...(command.requestId === undefined ? {} : { requestId: command.requestId }),
      terminal: this.infoFor(terminal, ctx.connectionId),
    });
  }

  private list(command: Extract<ShellCommand, { type: "shell.list" }>, ctx: ReplyContext): void {
    const principal = this.principalFor(ctx, command.requestId);
    if (principal === undefined) return;
    // The list is *derived from* authorization rather than filtered for presentation. An
    // unauthorized caller never reaches this line, and an authorized one sees only its own — so
    // there is no id here for anyone to then `shell.input` at.
    const terminals: ShellInfoMsg[] = [];
    for (const terminal of this.terminals.values()) {
      if (!ownsTerminal(principal, terminal)) continue;
      terminals.push(this.infoFor(terminal, ctx.connectionId));
    }
    ctx.reply({
      type: "shell.list.result",
      ...(command.requestId === undefined ? {} : { requestId: command.requestId }),
      terminals,
    });
  }

  private attach(command: Extract<ShellCommand, { type: "shell.attach" }>, ctx: ReplyContext): void {
    const principal = this.principalFor(ctx, undefined, command.target.terminalId);
    if (principal === undefined) return;
    const terminal = this.terminalFor(principal, command.target.terminalId, ctx);
    if (terminal === undefined) return;
    // Same three-part negotiation as `pty.attach`: the client must be able to receive bytes, the
    // reply channel must have a byte path, and that path must be genuinely raw.
    const raw = command.binary === true && ctx.rawBinary === true ? ctx.replyBinary : undefined;
    /**
     * **Re-checked per frame, not once at attach.**
     *
     * The subscriber map inside {@link PtyBridge} is a plain fan-out — it has no idea what
     * authorization is, which is correct for a component that also serves agent bindings. So the
     * check is applied at the boundary between the two: a subscription established when this caller
     * was authorized keeps delivering bytes for as long as the socket lives, and §4 puts output
     * delivery *inside* the boundary. Without this, withdrawing a role would stop new commands and
     * leave the byte stream running, which is a delay rather than a revocation.
     *
     * The cost is one comparison-shaped check per frame per subscriber, on a path that is already
     * base64-encoding the same bytes.
     */
    const viewer: Viewer = { requester: requesterOf(ctx), reply: ctx.reply.bind(ctx) };
    const stillAllowed = (): boolean => {
      if (this.mayReceive(viewer, terminal)) return true;
      terminal.bridge.detach(ctx.connectionId);
      return false;
    };
    terminal.bridge.attach(ctx.connectionId, {
      send: (event) => { if (stillAllowed()) viewer.reply(event); },
      ...(raw === undefined
        ? {}
        : { sendBinary: (header, payload) => { if (stillAllowed()) raw.call(ctx, header, payload); } }),
      ...(ctx.bufferedBytes === undefined ? {} : { bufferedBytes: ctx.bufferedBytes.bind(ctx) }),
    });
    ctx.reply({ type: "shell.writer", terminalId: terminal.terminalId, controlling: terminal.controller === ctx.connectionId });
  }

  private detach(command: Extract<ShellCommand, { type: "shell.detach" }>, ctx: ReplyContext): void {
    const principal = this.principalFor(ctx, undefined, command.target.terminalId);
    if (principal === undefined) return;
    const terminal = this.terminalFor(principal, command.target.terminalId, ctx);
    if (terminal === undefined) return;
    terminal.bridge.detach(ctx.connectionId);
  }

  private input(command: Extract<ShellCommand, { type: "shell.input" }>, ctx: ReplyContext): void {
    const principal = this.principalFor(ctx, undefined, command.target.terminalId);
    if (principal === undefined) return;
    const terminal = this.terminalFor(principal, command.target.terminalId, ctx);
    if (terminal === undefined) return;
    if (!this.holdsKeyboard(terminal, ctx)) return;
    terminal.bridge.write(decodePtyInput(command.dataB64));
  }

  private resize(command: Extract<ShellCommand, { type: "shell.resize" }>, ctx: ReplyContext): void {
    const principal = this.principalFor(ctx, undefined, command.target.terminalId);
    if (principal === undefined) return;
    const terminal = this.terminalFor(principal, command.target.terminalId, ctx);
    if (terminal === undefined) return;
    // Resize follows the writer (§6). Two panes of one terminal measuring themselves would otherwise
    // resize it on every layout change in either, and the shell would redraw at whichever size lost
    // the race last.
    if (!this.holdsKeyboard(terminal, ctx)) return;
    terminal.bridge.resize(command.cols, command.rows);
    // Everyone watching is told, because the size is a property of the terminal and every other view
    // is now letterboxing against a screen that changed shape.
    this.broadcast(terminal, terminal.bridge.snapshot());
  }

  private snapshot(command: Extract<ShellCommand, { type: "shell.snapshot" }>, ctx: ReplyContext): void {
    const principal = this.principalFor(ctx, undefined, command.target.terminalId);
    if (principal === undefined) return;
    const terminal = this.terminalFor(principal, command.target.terminalId, ctx);
    if (terminal === undefined) return;
    // Authorized on the same terms as everything else, and that is §7's replay rule made operative:
    // the retained bytes never reach a principal who was not authorized when they were captured,
    // because the only principal who can ever reach them is the one who owns the terminal.
    ctx.reply(terminal.bridge.snapshot());
  }

  private claim(command: Extract<ShellCommand, { type: "shell.claim" }>, ctx: ReplyContext): void {
    const principal = this.principalFor(ctx, undefined, command.target.terminalId);
    if (principal === undefined) return;
    const terminal = this.terminalFor(principal, command.target.terminalId, ctx);
    if (terminal === undefined) return;
    if (terminal.controller === ctx.connectionId) {
      ctx.reply({ type: "shell.writer", terminalId: terminal.terminalId, controlling: true });
      return;
    }
    terminal.controller = ctx.connectionId;
    // Told to every authorized viewer, each from its own point of view: the one that just took it
    // learns it has it, and the one that just lost it learns that too — which is the whole reason
    // this is a message rather than a return value.
    this.broadcastWriter(terminal);
  }

  private close(command: Extract<ShellCommand, { type: "shell.close" }>, ctx: ReplyContext): void {
    const principal = this.principalFor(ctx, undefined, command.target.terminalId);
    if (principal === undefined) return;
    const terminal = this.terminals.get(command.target.terminalId);
    /**
     * Idempotent (§5), and **the same answer for "gone" as for "not yours"**.
     *
     * Closing a terminal that has already gone is the ordinary path — a panel closed twice, or
     * closed just as its shell exited — so it is answered rather than refused. The trap is that
     * answering *differently* for somebody else's terminal turns idempotency into an oracle: a
     * caller learns which ids exist on this machine by watching which ones are refused and which
     * are acknowledged. So a terminal this principal may not have is indistinguishable from one
     * that never existed, on this path as on every other.
     */
    if (terminal === undefined || !ownsTerminal(principal, terminal)) {
      ctx.reply({ type: "shell.closed", terminalId: command.target.terminalId, reason: "closed" });
      return;
    }
    this.retire(terminal, "closed");
  }

  /**
   * Is this the connection holding the keyboard?
   *
   * A shell's writer arbitration is its own (§6). It must never fall back to the agent turn lease:
   * a shell renewing that lease would mark a conversation active that nobody touched, and would block
   * the people who are allowed to write to the agent.
   */
  private holdsKeyboard(terminal: Terminal, ctx: ReplyContext): boolean {
    if (terminal.controller === ctx.connectionId) return true;
    this.replyError(
      ctx,
      terminal.controller === undefined
        ? "no view holds this terminal's keyboard; claim it first"
        : "another view holds this terminal's keyboard; claim it to take over",
      undefined,
      terminal.terminalId,
    );
    return false;
  }

  /** Which cap, if any, this open would breach. Counted, not estimated. */
  private limitRefusal(principal: string, projectId?: string): string | undefined {
    const recent = (this.opens.get(principal) ?? []).filter((at) => at > this.nowMs() - this.limits.openWindowMs);
    this.opens.set(principal, recent);
    if (recent.length >= this.limits.openBurst) {
      return `too many terminals opened just now; wait a moment (limit ${this.limits.openBurst} per ${Math.round(this.limits.openWindowMs / 1000)}s)`;
    }
    if (this.terminals.size >= this.limits.global) {
      return `this daemon is already running ${this.limits.global} terminals, which is its limit`;
    }
    let mine = 0;
    let inProject = 0;
    for (const terminal of this.terminals.values()) {
      if (terminal.ownerUserId === principal) mine += 1;
      // **Across principals**, unlike the per-principal count above. §5 asks for a per-*project*
      // cap, and one that stopped at the caller's own terminals would be a second per-principal cap
      // wearing a project's name: two principals sharing this machine could open twice the stated
      // number in one checkout, which is the number a user reads as the limit.
      if (projectId !== undefined && terminal.projectId === projectId) inProject += 1;
    }
    if (mine >= this.limits.perPrincipal) {
      return `you already have ${this.limits.perPrincipal} terminals open, which is the limit`;
    }
    if (projectId !== undefined && inProject >= this.limits.perProject) {
      return `this project already has ${this.limits.perProject} terminals open, which is the limit`;
    }
    return undefined;
  }

  /**
   * End a terminal: kill the tree, clear the ring, tell the viewers, forget it.
   *
   * One path for every way a terminal ends — an explicit close, the shell exiting on its own, a
   * revocation, the daemon stopping — because §5 requires that natural exit reaps the same way an
   * explicit close does, and two paths would eventually disagree about which of these five steps
   * they perform.
   */
  private retire(terminal: Terminal, reason: ShellClosedReasonMsg, exitCode?: number): void {
    if (terminal.closing) return;
    terminal.closing = true;
    this.terminals.delete(terminal.terminalId);
    /**
     * **`dispose` first, and the order is load-bearing.**
     *
     * `dispose` flushes the batch the coalescing window is holding, and for a shell that batch is
     * usually the most important output there is — the last line of the command that just ended.
     * The flush goes to the *bridge's* subscribers; `shell.closed` goes to this manager's viewers,
     * which is a different list, so the two do not have to be interleaved.
     *
     * Doing it the other way round looks equivalent and is not: a client is entitled to tear its
     * panel down the instant it sees `shell.closed`, so bytes that arrive afterwards land on a view
     * that has gone. This ordering means everything the terminal ever produced has been delivered
     * before anybody is told it ended.
     */
    terminal.bridge.dispose();
    // §7: cleared on close. The bridge is gone, but the ring it holds is the retained output, and
    // "nobody has a handle to it" is a statement about this process's object graph rather than about
    // what is in its heap.
    terminal.bridge.clearRing();
    this.broadcast(terminal, {
      type: "shell.closed",
      terminalId: terminal.terminalId,
      reason,
      ...(exitCode === undefined ? {} : { exitCode }),
    });
    // Forced when the daemon itself is going away: the graceful path escalates on a *timer*, and a
    // process about to exit cannot promise to still be here when it fires. See `ShellHandle.close`.
    terminal.handle.close({ force: reason === "daemon-stopping" });
    this.deps.registry?.remove(terminal.terminalId);
    this.deps.onRetired?.({
      terminalId: terminal.terminalId,
      reason,
      retainedBytes: terminal.bridge.retainedBytes,
    });
  }

  /**
   * Withdraw a principal's access, and everything it retained with it.
   *
   * §7: the ring is cleared on revocation as well as on close. A role that is taken away has to take
   * the retained output with it, or the next thing that principal regains access to hands back the
   * screen from before the revocation.
   */
  revoke(principal: string): void {
    for (const terminal of [...this.terminals.values()]) {
      if (terminal.ownerUserId !== principal) continue;
      this.retire(terminal, "revoked");
    }
  }

  /**
   * A connection went away.
   *
   * The terminal does **not** close: ownership is by principal, and a panel must survive a reload
   * (§4). What goes is the byte subscription — nothing will read those frames — and the keyboard, so
   * the next view can take it rather than finding it held by a socket that no longer exists.
   */
  onDisconnect(connectionId: string): void {
    this.viewers.delete(connectionId);
    for (const terminal of this.terminals.values()) {
      terminal.bridge.detach(connectionId);
      if (terminal.controller !== connectionId) continue;
      delete terminal.controller;
      this.broadcastWriter(terminal);
    }
  }

  /**
   * Kill whatever a *previous* daemon left running, before this one starts answering.
   *
   * `stopAll` keeps "all shells die with `cadred`" on every ordinary exit and cannot keep it on a
   * crash — the pty master going away does not kill the child on either platform. This is the
   * startup half of that contract, and its safety argument is in {@link ShellProcessRegistry}.
   */
  reconcileOrphans(): { terminalId: string; pid: number }[] {
    return this.deps.registry?.reconcile() ?? [];
  }

  /** §5: all shells die with `cadred`. */
  async stopAll(): Promise<void> {
    this.stopped = true;
    for (const terminal of [...this.terminals.values()]) this.retire(terminal, "daemon-stopping");
    this.viewers.clear();
  }

  private infoFor(terminal: Terminal, connectionId: string): ShellInfoMsg {
    return {
      terminalId: terminal.terminalId,
      cwd: terminal.cwd,
      ...(terminal.projectId === undefined ? {} : { projectId: terminal.projectId }),
      cols: terminal.bridge.cols,
      rows: terminal.bridge.rows,
      shell: terminal.shell,
      createdAt: terminal.createdAt,
      controlling: terminal.controller === connectionId,
    };
  }

  private broadcastWriter(terminal: Terminal): void {
    for (const [connectionId, viewer] of this.viewers) {
      if (!this.mayReceive(viewer, terminal)) continue;
      viewer.reply({
        type: "shell.writer",
        terminalId: terminal.terminalId,
        controlling: terminal.controller === connectionId,
      });
    }
  }

  /**
   * Send an event about one terminal to the connections entitled to it — **and re-check, every time**.
   *
   * §4 puts broadcast selection inside the authorization boundary. Caching the answer from attach
   * time would mean a principal whose role was withdrawn keeps receiving output until it happens to
   * send another command, which is not a boundary but a delay.
   */
  private broadcast(terminal: Terminal, event: DaemonEventMsg): void {
    for (const viewer of this.viewers.values()) {
      if (!this.mayReceive(viewer, terminal)) continue;
      try {
        viewer.reply(event);
      } catch {
        // A socket that has closed between the check and the send. `onDisconnect` will clear it.
      }
    }
  }

  private mayReceive(viewer: Viewer, terminal: Terminal): boolean {
    const decision = authorizeShell(viewer.requester, { roleFor: this.deps.roleFor, isElevated: this.isElevated });
    return decision.allowed && ownsTerminal(decision.principal, terminal);
  }

  private replyError(ctx: ReplyContext, message: string, requestId?: string, terminalId?: string): void {
    ctx.reply({
      type: "shell.error",
      ...(requestId === undefined ? {} : { requestId }),
      ...(terminalId === undefined ? {} : { terminalId }),
      message,
    });
  }
}

function requesterOf(ctx: ReplyContext): ShellRequester {
  return {
    connectionId: ctx.connectionId,
    ...(ctx.identity === undefined ? {} : { identity: ctx.identity }),
    ...(ctx.local === undefined ? {} : { local: ctx.local }),
  };
}
