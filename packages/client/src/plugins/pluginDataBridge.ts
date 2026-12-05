/**
 * The `plugin.data.*` family: the host-owned methods a plugin reads the client's state through.
 *
 * # Why this is a dispatch fallback and not a set of registrations
 *
 * The bridge's registry is keyed on `(pluginId, contributionId, method)`, and the built-in bridges
 * install one entry per plugin they were compiled for. That model cannot express this family: the
 * members are **host-owned and answered for every plugin**, including a third-party package with no
 * client code at all, so there is no plugin id to register under and no contribution to name. What
 * the bridge gets instead is one more arm in its lookup — registered entry, then *this*, then the
 * service forward — so an unregistered `plugin.data.*` call is answered by the host rather than
 * forwarded to the calling plugin's own service.
 *
 * The dispatch keeps that ordering literal: a plugin that registers its own `plugin.data.*` handler
 * still wins, which is what lets a bundled plugin supersede a method while the family is young.
 *
 * # The routing rule, enforced in three places
 *
 * 1. **Identity, never the payload.** The registration is built from the request, but the *handler*
 *    is handed the identity the bridge validated — not the request's own fields — and
 *    {@link checkPluginDataParams} refuses a recognised anchor key in `params` that disagrees with
 *    it. The bridge's guard covers the envelope only and reads nothing in `params`, which a plugin
 *    writes freely, so this refusal is the check that does not otherwise exist.
 * 2. **A call always targets a machine.** {@link pluginDataRegistration} returns nothing for a frame
 *    with no `machineId`, so an `app`-level instance falls through to the ordinary refusal, and
 *    {@link pluginDataScope} refuses one whose anchors name a different connection.
 * 3. **The daemon forward rebuilds its anchors from the identity.** Not from `params` — see
 *    {@link forwardData}. This is the `#1007` class, a read served through the wrong machine's
 *    connection, and the fix direction is routing rather than a patch.
 *
 * Those three are the *substitute* for permission enforcement, which the owner deferred. What is
 * declared-and-shown but not enforced is in `PluginPermission`'s comment and in the install consent
 * string; what is enforced is this file plus the scope chain plus the daemon's own role gate.
 */

import {
  checkPluginDataParams,
  pluginDataSourceOf,
  pluginDataScope,
  pluginMachine,
  pluginPresence,
  pluginProjectWorktrees,
  pluginSession,
  pluginSessionLoop,
  pluginSessionPlan,
  pluginSessionRounds,
  pluginSessionVcs,
  pluginSessions,
  pluginSubagents,
  type PluginDataAnchors,
  type PluginDataSource,
  type PluginSessionPlan,
} from "./pluginData.js";
import type { PluginBridgeCallRequest, PluginBridgeMethodRegistration, PluginMachineBridgeIdentity } from "../workbench/pluginBridge.js";
import type { SessionState } from "../store/store.js";
import type { SessionHistoryResultMsg } from "@cadre/protocol";

/**
 * The method names, and **the whole family**.
 *
 * Named here rather than spelled at each use so the effect table in `pluginBridge.ts` and the
 * readers below cannot drift: a member added in one place and not the other is a method that is
 * refused at dispatch or has no reader, and both are loud rather than silent.
 */
export const PLUGIN_DATA_METHODS = {
  machine: "plugin.data.machine",
  sessionsList: "plugin.data.sessions.list",
  sessionsSummary: "plugin.data.sessions.summary",
  sessionsSubagents: "plugin.data.sessions.subagents",
  sessionsRounds: "plugin.data.sessions.rounds",
  sessionsEvents: "plugin.data.sessions.events",
  sessionsPlan: "plugin.data.sessions.plan",
  sessionsLoop: "plugin.data.sessions.loop",
  presence: "plugin.data.presence",
  vcsStatus: "plugin.data.vcs.status",
  vcsSummary: "plugin.data.vcs.summary",
  vcsDiff: "plugin.data.vcs.diff",
  vcsRemote: "plugin.data.vcs.remote",
} as const;

export type PluginDataMethod = (typeof PLUGIN_DATA_METHODS)[keyof typeof PLUGIN_DATA_METHODS];

/** Which of the two places answers a method: the client's own state, or the machine's daemon. */
export type PluginDataSourceKind = "client" | "daemon";

/**
 * Where each member is answered.
 *
 * The split is the spec's §5.1, and it is not a performance choice: a member is daemon-sourced
 * exactly when the answer is not in the client's store — a session's diff and its remote are read on
 * the machine, because only the machine has the checkout.
 */
export const PLUGIN_DATA_SOURCES: Readonly<Record<PluginDataMethod, PluginDataSourceKind>> = {
  [PLUGIN_DATA_METHODS.machine]: "client",
  [PLUGIN_DATA_METHODS.sessionsList]: "client",
  [PLUGIN_DATA_METHODS.sessionsSummary]: "client",
  [PLUGIN_DATA_METHODS.sessionsSubagents]: "client",
  [PLUGIN_DATA_METHODS.sessionsRounds]: "client",
  [PLUGIN_DATA_METHODS.sessionsEvents]: "daemon",
  [PLUGIN_DATA_METHODS.sessionsPlan]: "client",
  [PLUGIN_DATA_METHODS.sessionsLoop]: "client",
  [PLUGIN_DATA_METHODS.presence]: "client",
  [PLUGIN_DATA_METHODS.vcsStatus]: "client",
  [PLUGIN_DATA_METHODS.vcsSummary]: "daemon",
  [PLUGIN_DATA_METHODS.vcsDiff]: "daemon",
  [PLUGIN_DATA_METHODS.vcsRemote]: "daemon",
};

/**
 * The daemon command each forwarded member reaches, and the anchors it is rebuilt with.
 *
 * **The anchors come from the identity, never from `params`.** Every forwarded member takes a
 * `sessionId` that the *caller named*, so the identity must still own that session — see
 * {@link forwardData}, which resolves the session out of the identity's own scope before any command
 * is built. A plugin naming a session it cannot read is refused, not forwarded.
 */
export const PLUGIN_DATA_UPSTREAM: Readonly<Record<string, string>> = {
  [PLUGIN_DATA_METHODS.sessionsEvents]: "session.history",
  [PLUGIN_DATA_METHODS.vcsSummary]: "vcs.summary",
  [PLUGIN_DATA_METHODS.vcsDiff]: "vcs.diff",
  [PLUGIN_DATA_METHODS.vcsRemote]: "vcs.remote",
};

/**
 * Manifest permission required to invoke each `plugin.data.*` member (#120 permission enforcement).
 * Enforced whenever the host supplies `getPluginPermissions`; callers that omit the required
 * permission from their manifest are refused before touching the store or forwarding to the daemon.
 */
export const PLUGIN_DATA_PERMISSIONS: Readonly<Record<PluginDataMethod, string>> = {
  [PLUGIN_DATA_METHODS.machine]: "data:sessions",
  [PLUGIN_DATA_METHODS.sessionsList]: "data:sessions",
  [PLUGIN_DATA_METHODS.sessionsSummary]: "data:sessions",
  [PLUGIN_DATA_METHODS.sessionsSubagents]: "data:sessions",
  [PLUGIN_DATA_METHODS.sessionsRounds]: "data:sessions",
  [PLUGIN_DATA_METHODS.sessionsEvents]: "data:sessions",
  [PLUGIN_DATA_METHODS.sessionsPlan]: "data:sessions",
  [PLUGIN_DATA_METHODS.sessionsLoop]: "data:sessions",
  [PLUGIN_DATA_METHODS.presence]: "data:sessions",
  [PLUGIN_DATA_METHODS.vcsStatus]: "data:git",
  [PLUGIN_DATA_METHODS.vcsSummary]: "data:git",
  [PLUGIN_DATA_METHODS.vcsDiff]: "data:git",
  [PLUGIN_DATA_METHODS.vcsRemote]: "data:git",
};

/** What a data call may take from the client's state, and how much of it is redacted. */
export interface PluginDataRedaction {
  /** Replace an absolute path with its last segment, keeping the shape a reader needs. */
  readonly paths: boolean;
  /** Withhold the text a person typed, keeping the turn's shape. */
  readonly prompts: boolean;
}

/**
 * The store seam and the daemon readers the family needs.
 *
 * Passed in rather than imported, for `hostRuntime.ts`'s reason: this module is reached from
 * `workbench/pluginBridge.ts` and the wiring lives in `main.tsx`, so importing the controller here
 * would close a cycle.
 */
export interface PluginDataDeps {
  /** Read **live**, on every call, exactly as `canWrite` is — a stale snapshot answers stale data. */
  getState(): Pick<SessionState, "active" | "sessions" | "projects" | "worktrees" | "worktreeStatuses" | "worktreeFiles" | "machines" | "presence" | "turns" | "transcripts">
    & Partial<Pick<SessionState, "history" | "historyReading">>;
  /**
   * The controller's own git readers.
   *
   * **The plugin path reuses these rather than sending its own commands**, which is what keeps
   * per-machine routing in one place: `askVcs` resolves the machine from the *session's own store
   * row*, so a relay workspace cannot serve one machine's git data over another machine's
   * connection. A second implementation here would be a second place for that to be got wrong, and
   * `#1007` — a package icon read through the workspace engine instead of this computer's connection
   * — is what getting it wrong looks like.
   */
  readVcsSummary(sessionId: string): Promise<unknown>;
  /**
   * One diff, **bounded in bytes**, because the answer crosses the frame bridge.
   *
   * `maxBytes` is required here where the controller's own method has it optional, and that is the
   * point: a caller reaching this interface is a plugin, and a plugin's reply is refused outright
   * when it exceeds {@link PLUGIN_BRIDGE_MAX_PAYLOAD_BYTES}. A default of `undefined` would mean the
   * daemon's own 512 KiB, which the bridge then throws away — a full round trip across the relay for
   * an answer the caller never sees. See {@link PLUGIN_DATA_VCS_DIFF_MAX_BYTES}.
   */
  readVcsDiff(sessionId: string, target: string, maxBytes: number): Promise<unknown>;
  readVcsRemote(sessionId: string): Promise<unknown>;
  /** One page of a session's transcript, by the daemon's own opaque cursor. */
  readSessionHistory?(sessionId: string, before: string | undefined, maxBytes: number): Promise<unknown>;
  /** Whether this plugin is enabled on this machine, when the client knows. Absent reads as enabled. */
  isPluginInstalled?(pluginId: string): boolean;
  /**
   * Declared manifest permissions for `pluginId` on `machineId`, when the host knows its manifest.
   * When present and the manifest omits the required permission for a `plugin.data.*` method, the
   * call is refused before reading store state or forwarding to the daemon.
   */
  getPluginPermissions?(pluginId: string, machineId: string): readonly string[] | undefined;
}

/**
 * The registration for an unregistered `plugin.data.*` call, or `undefined` when the method is not
 * one of this build's — in which case the ordinary service forward and its refusal still apply.
 *
 * Everything about the returned registration is host-decided: the handler is this module's, the
 * `effect` comes from the bridge's own table rather than from anything the frame sent, and the only
 * inputs are the validated identity and `params`.
 */
export function pluginDataRegistration(
  request: PluginBridgeCallRequest,
  deps: PluginDataDeps,
): PluginBridgeMethodRegistration | undefined {
  const method = request.method;
  if (!isPluginDataMethod(method)) return undefined;
  // No machine, no data: an `app` frame falls through to the ordinary refusal rather than reaching a
  // reader that would have to guess which machine it meant.
  if (request.machineId === undefined) return undefined;
  const source = PLUGIN_DATA_SOURCES[method];
  return {
    // The class is the bridge's table's, not the frame's word: `pluginDataEffect` is the single
    // declaration, and dispatch reads it rather than this registration for exactly that reason.
    handler: (params, identity) => answer(method, params, identity as PluginMachineBridgeIdentity, deps, source),
  };
}

/** Whether a method name is one this build answers. */
export function isPluginDataMethod(method: string): method is PluginDataMethod {
  return Object.prototype.hasOwnProperty.call(PLUGIN_DATA_SOURCES, method);
}

/**
 * Answer one call.
 *
 * The refusal order is deliberate and is asserted by the tests: **the params check runs before
 * anything is read or sent**. A call whose `params.machineId` disagrees with its identity is refused
 * without touching the store, without reaching the daemon, and without the caller learning anything
 * about what it pointed at.
 */
async function answer(
  method: PluginDataMethod,
  params: unknown,
  identity: PluginMachineBridgeIdentity,
  deps: PluginDataDeps,
  source: PluginDataSourceKind,
): Promise<unknown> {
  const state = deps.getState();
  const refusal = checkPluginDataParams(params, identity);
  if (refusal !== undefined) throw new Error(refusal);
  if (deps.isPluginInstalled?.(identity.pluginId) === false) throw new Error("this plugin is not enabled on this machine");
  if (deps.getPluginPermissions !== undefined) {
    const requiredPermission = PLUGIN_DATA_PERMISSIONS[method];
    const declaredPermissions = deps.getPluginPermissions(identity.pluginId, identity.machineId);
    // Fail closed whenever the host supplies `getPluginPermissions`: an unknown or uninstalled
    // manifest (`undefined`) is refused rather than bypassing per-method permission enforcement.
    if (declaredPermissions === undefined || !declaredPermissions.includes(requiredPermission)) {
      throw new Error(`permission denied: ${identity.pluginId} must declare "${requiredPermission}" to call ${method}`);
    }
  }
  if (pluginDataScope(identity, state.active.contextId) === undefined) throw new Error("this call is not bound to a usable machine or chat");
  const args = asRecord(params);
  /*
    **One projection, on both paths, and nothing returns ahead of it.**

    The daemon branch used to return here -- `return await forwardData(...)` sat above the
    `project(...)` call -- so the three forwarded members handed a frame the machine's directory
    layout while the client-sourced members beside them had it withheld (`#1120`). That was not a
    decision about the daemon's fields; it was an `if` that happened to come first, and it is the
    shape that lets the *next* member added on either side inherit whichever behaviour its branch
    was written in.

    So the source no longer chooses whether to project, only what to read: both branches produce a
    value, and {@link project} is applied once, below, to whatever came back. A method added later
    cannot opt out of it by being written on the other branch, and a daemon-sourced method added
    later cannot forget it -- which a second `project` call at the other `return` would have let it.
  */
  const value = source === "daemon"
    ? await forwardData(method, args, identity, deps)
    : clientValue(method, pluginDataSourceOf(state), identity, args);
  return project(value, method, args);
}

/**
 * The client-sourced half of {@link answer}: the reader's value, unprojected.
 *
 * Split out so the projection happens exactly once, at one `return` -- see {@link answer}. A
 * reader's `undefined` for a call it cannot serve is a **refusal**, not an empty answer, and the
 * projection is written to pass it through untouched for that reason.
 */
function clientValue(
  method: PluginDataMethod,
  source: PluginDataSource,
  identity: PluginDataAnchors,
  args: Record<string, unknown>,
): unknown {
  const reader = CLIENT_READERS[method];
  return reader === undefined ? undefined : reader(source, identity, args);
}

/** A reader over the client's own state. `undefined` means "this method has no such reader". */
type ClientReader = (source: PluginDataSource, anchors: PluginDataAnchors, params: Record<string, unknown>) => unknown;

/**
 * The client-sourced half.
 *
 * A reader answers `undefined` for a call it cannot serve — an unknown session, one outside the
 * caller's scope — and that is a **refusal**, not an empty answer. The two must not be conflated: an
 * empty list about a session the caller may not read is indistinguishable from an empty session, and
 * a plugin cannot tell "there is nothing here" from "you may not look".
 */
const CLIENT_READERS: Readonly<Record<string, ClientReader>> = {
  [PLUGIN_DATA_METHODS.machine]: (source, anchors) => pluginMachine(source, anchors),
  [PLUGIN_DATA_METHODS.sessionsList]: (source, anchors) => pluginSessions(source, anchors),
  [PLUGIN_DATA_METHODS.sessionsSummary]: (source, anchors, params) => withSessionId(params, (id) => pluginSession(source, anchors, id)),
  [PLUGIN_DATA_METHODS.sessionsSubagents]: (source, anchors, params) => withSessionId(params, (id) => pluginSubagents(source, anchors, id)),
  [PLUGIN_DATA_METHODS.sessionsRounds]: (source, anchors, params) => withSessionId(params, (id) => pluginSessionRounds(source, anchors, id)),
  [PLUGIN_DATA_METHODS.sessionsPlan]: (source, anchors, params) => withSessionId(params, (id) => {
    const plan = pluginSessionPlan(source, anchors, id);
    return plan === undefined ? undefined : clampPlan(plan);
  }),
  [PLUGIN_DATA_METHODS.sessionsLoop]: (source, anchors, params) => withSessionId(params, (id) => pluginSessionLoop(source, anchors, id)),
  [PLUGIN_DATA_METHODS.presence]: (source, anchors, params) => withSessionId(params, (id) => pluginPresence(source, anchors, id)),
  [PLUGIN_DATA_METHODS.vcsStatus]: (source, anchors, params) => {
    if (typeof params.projectId === "string") return pluginProjectWorktrees(source, anchors, params.projectId);
    return withSessionId(params, (id) => pluginSessionVcs(source, anchors, id));
  },
};

/**
 * Fit a plan inside the bridge's envelope.
 *
 * A plan is model-written text with no bound of its own, and the bridge refuses an oversized result
 * outright rather than delivering part of it. So each entry's text is cut to
 * {@link PLUGIN_DATA_PLAN_ENTRY_CHARS} and entries are kept, first to last, while the answer fits
 * {@link PLUGIN_DATA_EVENTS_MAX_BYTES}; `truncated` says that something was cut, so a frame can say
 * so rather than present a shortened plan as the whole of it.
 */
function clampPlan(plan: PluginSessionPlan): PluginSessionPlan & { truncated?: true } {
  if (plan.entries === undefined) return plan;
  let truncated = false;
  const kept: NonNullable<PluginSessionPlan["entries"]> = [];
  let bytes = jsonByteLength({ ...plan, entries: [], truncated: true });
  for (const entry of plan.entries) {
    const content = entry.content.length > PLUGIN_DATA_PLAN_ENTRY_CHARS ? entry.content.slice(0, PLUGIN_DATA_PLAN_ENTRY_CHARS) : entry.content;
    if (content !== entry.content) truncated = true;
    const next = { ...entry, content };
    const size = jsonByteLength(next) + 1;
    if (bytes + size > PLUGIN_DATA_EVENTS_MAX_BYTES) {
      truncated = true;
      break;
    }
    bytes += size;
    kept.push(next);
  }
  return { ...plan, entries: kept, ...(truncated ? { truncated: true as const } : {}) };
}

/** The most characters of one plan entry `plugin.data.sessions.plan` carries. */
export const PLUGIN_DATA_PLAN_ENTRY_CHARS = 2000;

/**
 * Run `read` for the session `params` names.
 *
 * `undefined` when `params` names no session at all, which a method that needs one must treat as a
 * refusal rather than as "the whole machine".
 */
function withSessionId(params: Record<string, unknown>, read: (sessionId: string) => unknown): unknown {
  const sessionId = typeof params.sessionId === "string" && params.sessionId.length > 0 ? params.sessionId : undefined;
  return sessionId === undefined ? undefined : read(sessionId);
}

/**
 * Forward one member to the daemon — **on the identity's connection, for a session the identity
 * owns**.
 *
 * The session is resolved through {@link pluginSession}, i.e. out of the caller's own scope, and the
 * command is then built by the controller's own reader, which resolves the machine from that
 * session's store row. So both halves of the routing are the identity's: which session, and which
 * machine. A plugin that names a session outside its anchors is refused before any command exists,
 * which is what the `#1007` class requires and what the per-machine test asserts.
 */
async function forwardData(
  method: PluginDataMethod,
  params: Record<string, unknown>,
  identity: PluginMachineBridgeIdentity,
  deps: PluginDataDeps,
): Promise<unknown> {
  const state = deps.getState();
  const scope = pluginDataSourceOf(state);
  const sessionId = typeof params.sessionId === "string" && params.sessionId.length > 0 ? params.sessionId : undefined;
  if (sessionId === undefined) throw new Error(`${method} needs a sessionId`);
  if (pluginSession(scope, identity, sessionId) === undefined) {
    throw new Error(`${method}: this plugin cannot read that session`);
  }
  switch (method) {
    case PLUGIN_DATA_METHODS.vcsSummary:
      return await deps.readVcsSummary(sessionId);
    case PLUGIN_DATA_METHODS.vcsRemote:
      return await deps.readVcsRemote(sessionId);
    case PLUGIN_DATA_METHODS.vcsDiff: {
      // The target is the plugin's own field and is passed through **verbatim**: the daemon validates
      // it (a leading `-` refused, a sha 7..40 hex, no climb out of the checkout) and that validation
      // is the one implementation of the rule. A second check here would be a second opinion.
      const target = typeof params.target === "string" ? params.target : undefined;
      if (target === undefined || target.length === 0) throw new Error(`${method} needs a target`);
      // **The budget, clamped here rather than trusted.** The daemon bounds its reply too, but a
      // plugin that asked for the daemon's full ceiling would have its answer refused by the bridge
      // *after* the round trip — the daemon has no way to know which transport is asking. So the
      // question is asked in the caller's own terms, exactly as `sessionsEvents` above does it.
      //
      // **A value that cannot be a budget is treated as absent, not floored to one byte.** Zero,
      // a negative and a non-finite number all reach here from a frame, and none of them is a
      // request for the smallest possible diff: flooring them yields a reply of one byte, which
      // reads as "this file did not change" rather than as "you asked a nonsense question". The
      // default is the honest answer to a question that was not asked.
      // **Floored to an integer as well as clamped.** `vcs.diff`'s field is `z.number().int()` on
      // the wire and `Option<i64>` on the daemon, so a fractional budget a frame happened to send
      // (`512.5`) would be refused by a schema the caller cannot see, or fail to deserialize — a
      // rejection that reads as a broken daemon rather than as a bad argument. A budget is a byte
      // count; half a byte is not one, and the floor is the smaller request, which is the safe way
      // to be wrong about a size.
      const asked = typeof params.maxBytes === "number" && Number.isFinite(params.maxBytes) && params.maxBytes >= 1
        ? Math.floor(params.maxBytes)
        : undefined;
      const maxBytes = asked === undefined
        ? PLUGIN_DATA_VCS_DIFF_DEFAULT_BYTES
        : Math.min(asked, PLUGIN_DATA_VCS_DIFF_MAX_BYTES);
      return await deps.readVcsDiff(sessionId, target, maxBytes);
    }
    case PLUGIN_DATA_METHODS.sessionsEvents: {
      /*
        `session.history`, by the daemon's own opaque cursor — never a `seq`.

        A `seq` on the live path is a position in the replay *ring* and the file's cursor is a byte
        offset, and `history.ts` says the two "are **not** comparable as numbers and must not be
        merged by sorting on `seq`". The page is bounded in **bytes** rather than in events, because
        the bridge refuses an oversized result rather than paging it and one transcript line on the
        local corpus reaches 1.35 MB — so a page defined in events cannot bound its own size.
      */
      if (deps.readSessionHistory === undefined) throw new Error(`${method} is not available in this build`);
      const before = typeof params.cursor === "string" ? params.cursor : undefined;
      const maxBytes = typeof params.maxBytes === "number" && Number.isFinite(params.maxBytes)
        ? Math.max(1, Math.min(params.maxBytes, PLUGIN_DATA_EVENTS_MAX_BYTES))
        : PLUGIN_DATA_EVENTS_DEFAULT_BYTES;
      const page = await deps.readSessionHistory(sessionId, before, maxBytes) as SessionHistoryResultMsg;
      // The daemon bounds the *read*; this bounds the *answer*. One transcript line on the local
      // corpus reaches 1.35 MB (`history.ts`), which is several times the whole bridge envelope, so
      // a page measured in events cannot bound its own size — events are dropped until the answer
      // fits, and `skipped`/`skippedKinds` say how many went and of which kinds, so a caller can tell
      // a complete page from a clamped one instead of inferring it from a short read.
      return clampHistoryPage(page, maxBytes);
    }
    default:
      throw new Error(`${method} has no upstream command`);
  }
}

/**
 * Fit a page inside the bridge's envelope, reporting what did not fit.
 *
 * **Two bounds, and they are different questions.** `maxBytes` is what the caller asked for, and
 * {@link PLUGIN_DATA_ENVELOPE_BYTES} is what the port will actually carry — the second is a hard
 * ceiling, and a page that crosses it is not a big answer but *no* answer, because the bridge
 * rejects an oversized result outright. So the caller's bound is a target and the envelope is the
 * limit, and an event is kept only when it fits both (with the one exception below).
 *
 * **The count is honest, and it is the point.** An event that does not fit is dropped in favour of
 * nothing rather than returned as a truncated fragment: a half-parsed transcript line is a wrong
 * answer, and a caller has a way to fetch one event whole (a narrower page) that does not involve
 * showing somebody a mangled record. What it must never do is drop one silently — a plugin summing
 * events would account for fewer than the session holds and conclude the transcript is short, which
 * is exactly the "cannot tell a truncation from a short session" failure the history seam flag
 * exists to avoid.
 *
 * **Even the first event is held to the envelope.** An earlier version exempted it so that a merely
 * small `maxBytes` would not answer with an empty page, and that exemption was a hole: an event
 * larger than the whole envelope was kept, the answer then exceeded the bridge's limit, and the
 * frame got a generic failure instead of the bounded page it asked for — with nothing to tell it
 * what had happened. The exemption is now only over `maxBytes`, never over the envelope.
 *
 * The answer is measured with `jsonByteLength` — the same function the bridge measures every result
 * with — rather than `String.length`, which counts UTF-16 code units and so under-counts every
 * non-ASCII byte, and a transcript is full of them.
 *
 * # A replacement event is placed before anything else, and that is what #1162 was
 *
 * The rest of the page fills **oldest first**, which is the file's own order (`session.history`
 * returns events oldest first): each event that fits the remaining budget is kept, and one that does
 * not is stepped over, so a smaller event after a large one can still be kept.
 *
 * Filled that way alone, the clamp was a trap for the four kinds whose newest event **is** the state.
 * `plan`, `goal`, `loop` and `mcp_status` are **replacements**, not deltas (`event-kind.ts`: "a
 * reader replaces whatever it held"), and a greedy oldest-first fill over an over-budget page kept an
 * older plan and dropped the newer one — a checklist the agent abandoned, presented as current, with
 * nothing in the answer saying so. Paging could not recover it either: the daemon's cursor is the
 * offset of the window's *oldest* line (`cadre-adapter/src/history.rs`: `start =
 * lines.first().offset`), so the next page is older still and the dropped newer plan was never handed
 * to any caller.
 *
 * So the clamp runs in two passes:
 *
 * 1. **The newest event of each replacement kind in the page is placed first**, newest of those
 *    first, under the same envelope/budget rule as everything else (the first one placed takes the
 *    one-event exemption from the caller's budget).
 * 2. **Everything else fills oldest first, as before** — except that an earlier event of a
 *    replacement kind whose newest event was *not* placed is dropped too. It is superseded by an event
 *    the page does not carry, so keeping it would put back exactly the stale state pass 1 exists to
 *    keep out.
 *
 * The answer is restored to the file's order before it is returned. Two guarantees follow, and they
 * are what a consumer can rely on:
 *
 * - **A page that holds a replacement event of some kind holds the newest one of that kind in its
 *   window.** An older plan beside the newest is history and may stay; an older plan *instead of*
 *   the newest cannot happen.
 * - **`skippedKinds` names the kinds that were dropped**, so a page missing a plan can be told apart
 *   from a page that dropped one. When `plan` is not in it, the window held no plan the page left
 *   out, and if the page carries none the current one is further back — paging with the cursor
 *   reaches it. When `plan` *is* in it and the page carries none, the window's newest plan did not
 *   fit, and an older page would only hold a superseded one. A larger `maxBytes` (up to
 *   {@link PLUGIN_DATA_EVENTS_MAX_BYTES}) for the same page brings it back when the caller's budget
 *   was what excluded it; when the envelope was — the plan alone, or the plan beside a newer
 *   replacement event of another kind, is larger than it — nothing through this method recovers it,
 *   and `skippedKinds` is what lets a caller say so rather than show an older plan.
 *
 * **This is still bounded history rather than a read of the session's current state.** The newest
 * window is the vendor's transcript file; a replacement event the engine emits only on its live
 * stream (a `loop`, for one) is in no window at all. The host's own card reads a plan from
 * `joinHistory(older, live)` in `SessionPanel`, which this family does not expose.
 */
function clampHistoryPage(page: SessionHistoryResultMsg, maxBytes: number): unknown {
  const events = page.events ?? [];
  // Read defensively: the page is the daemon's, and a malformed event must cost that event its
  // place in the replacement rule rather than throw the whole answer away.
  const kindOf = (index: number): string | undefined => (events[index] as { event?: { kind?: unknown } } | undefined)?.event?.kind as string | undefined;
  const kinds = [...new Set(events.map((_, index) => kindOf(index)).filter((kind) => kind !== undefined))];
  // What the envelope costs *besides* the events: the type, the request id, the identity fields,
  // the cursor and the `hasMore` flag. Measured rather than estimated, because every one of those
  // is attacker-influenced in length (an opaque cursor is the daemon's, but `error` is a string) and
  // a guessed constant is how a page that "obviously" fits gets refused. `skipped` and `skippedKinds`
  // are not reserved here: they are a count and a list of distinct kind names, a few hundred bytes
  // at most, and they ride in the margin between this envelope and the bridge's own limit, as
  // `skipped` always has. Reserving them would refuse a lone event that fits whole and needs neither.
  const overhead = jsonByteLength({ ...page, events: [] });
  const budget = Math.min(maxBytes, PLUGIN_DATA_ENVELOPE_BYTES) - overhead;
  const envelope = PLUGIN_DATA_ENVELOPE_BYTES - overhead;
  const keep = new Array<boolean>(events.length).fill(false);
  let placed = 0;
  let bytes = 0;
  const tryPlace = (index: number): boolean => {
    const size = jsonByteLength(events[index]);
    // The first event is exempt from the *caller's* budget so a small `maxBytes` cannot answer with
    // an empty page -- an empty page is indistinguishable from the end of the conversation -- but
    // never from the envelope, because crossing that produces no answer at all rather than a big
    // one. An event bigger than the whole envelope is therefore skipped, and `skipped` says so.
    // The envelope first, always; the caller's budget second, and only once something is kept.
    const withinEnvelope = bytes + size <= envelope;
    const withinBudget = placed === 0 || bytes + size <= budget;
    if (!withinEnvelope || !withinBudget) return false;
    keep[index] = true;
    placed += 1;
    bytes += size;
    return true;
  };

  // Pass 1: the newest event of each replacement kind, newest first.
  const newestOfKind = new Map<string, number>();
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const kind = kindOf(index);
    if (kind !== undefined && REPLACEMENT_KINDS.has(kind) && !newestOfKind.has(kind)) newestOfKind.set(kind, index);
  }
  const superseded = new Set<string>();
  for (const [kind, index] of newestOfKind) {
    if (!tryPlace(index)) superseded.add(kind);
  }
  // Pass 2: the rest, oldest first, never an earlier replacement whose newest was not placed.
  for (let index = 0; index < events.length; index += 1) {
    const kind = kindOf(index);
    if (kind !== undefined && (newestOfKind.get(kind) === index || superseded.has(kind))) continue;
    tryPlace(index);
  }

  const kept = events.filter((_, index) => keep[index]);
  const skipped = events.length - kept.length;
  if (skipped === 0) return { ...page, events: kept };
  const skippedKinds = kinds.filter((kind) => events.some((_, index) => !keep[index] && kindOf(index) === kind));
  return { ...page, events: kept, skipped, skippedKinds };
}

/**
 * The event kinds whose newest event is the whole state (`event-kind.ts`: "A **replacement**, never
 * a delta"), and which the clamp therefore places before anything else. A kind added to the protocol
 * as a replacement belongs here too; one that is additive (`pr`) or a per-id snapshot (`subagent`)
 * does not, because its newest event is not the state on its own.
 */
const REPLACEMENT_KINDS: ReadonlySet<string> = new Set(["plan", "goal", "loop", "mcp_status"]);

/**
 * The encoded size of a value, or `Infinity` for one the port could not carry at all.
 *
 * `TextEncoder` rather than `String.length`, which counts UTF-16 code units: a transcript is full of
 * non-ASCII, and a budget measured in the wrong unit is a budget that admits an oversized page
 * exactly when it matters.
 */
function jsonByteLength(value: unknown): number {
  try {
    return new TextEncoder().encode(JSON.stringify(value) ?? "").byteLength;
  } catch {
    // A cyclic object cannot cross the port; treating it as unbounded is what makes the caller see
    // a bounded page rather than the thrown serialization.
    return Number.POSITIVE_INFINITY;
  }
}

/**
 * The hard ceiling a page is fitted inside.
 *
 * Below the bridge's own `PLUGIN_BRIDGE_MAX_PAYLOAD_BYTES` (64 KiB) because the envelope also holds
 * the JSON *around* the payload — the type, the identity fields, the nonce — and a result that
 * exactly fills the limit is refused rather than delivered. The margin is the room that surrounding
 * message needs, and it is generous on purpose: overshooting it costs a caller its whole answer.
 */
export const PLUGIN_DATA_ENVELOPE_BYTES = 56 * 1024;

/**
 * The byte ceiling a page may ask for, and the default.
 *
 * Below the bridge's own 64 KiB envelope, because the envelope also carries the JSON around the
 * payload and a result that exactly fills it is refused rather than delivered — the frame must leave
 * room for the message that carries the answer. The default is the smaller figure, since a pane
 * asking for one round should not pull a megabyte across the port.
 */
export const PLUGIN_DATA_EVENTS_MAX_BYTES = 48 * 1024;
export const PLUGIN_DATA_EVENTS_DEFAULT_BYTES = 16 * 1024;

/**
 * The most patch a plugin may ask a diff for, and what it gets when it does not say.
 *
 * **Well under the bridge's own 64 KiB result bound, and that is not timidity.** Two things sit
 * outside the patch budget and both count against the same envelope: the reply's own fields (the
 * echoed `target`, the ids, every file's path, a rename's old path), and the fact that the bridge
 * measures the **serialised** result — so every quote and newline inside a patch is escaped and
 * costs two bytes on the wire rather than one. A budget of exactly the bridge's bound would be
 * refused by the bridge for a diff made of quotes.
 *
 * So this is a heuristic with a recovery path rather than a guarantee: a plugin refused for size
 * retries smaller. `PLUGIN_DATA_VCS_DIFF_DEFAULT_BYTES` is deliberately much smaller than the
 * ceiling, because the ordinary diff is a few lines and a plugin that wants more can ask.
 *
 * # What this does not bound, written down because the number looks like a guarantee
 *
 * **It bounds patches, and a reply is more than its patches.** The daemon's file cap is a *count*
 * (`VCS_DIFF_FILE_LIMIT`, 50) with no bound on the strings inside those records, so fifty files
 * with ~1,000-character paths serialise to about **100 KiB with every patch empty** — over the
 * bridge's limit whatever budget is asked for. A retry cannot recover from that, because the size
 * is not in the part this budget controls.
 *
 * Reaching it needs a repository with fifty such paths in one commit, which is why it is a stated
 * limit rather than something fixed here: the repair is a byte bound on the *record* fields (paths
 * and rename sources) in `git_view.rs`, and it belongs in the same change as any other reply-field
 * bound. Until then a plugin that meets one is refused generically, exactly as it was before this
 * budget existed — this change does not make that case worse, and must not be read as fixing it.
 */
export const PLUGIN_DATA_VCS_DIFF_MAX_BYTES = 32 * 1024;
export const PLUGIN_DATA_VCS_DIFF_DEFAULT_BYTES = 16 * 1024;

/** Apply a method's redaction to a projection, where it declared one. */
function project(value: unknown, method: string, params: Record<string, unknown>): unknown {
  const redaction = redactionFor(method, params);
  if (value === undefined || value === null) return value;
  return Array.isArray(value) ? value.map((entry) => redactEntry(entry, redaction)) : redactEntry(value, redaction);
}

/**
 * The redaction each member applies, **exhaustively**.
 *
 * # Why this is a table rather than a `switch` with a default
 *
 * It used to be a `switch` whose `default: return undefined` meant "no redaction", and that default
 * was the bypass: a member the author forgot to list was not redacted quietly, and `vcs.status`
 * (client-sourced, absolute `WorktreeInfo.path`) plus all three daemon-sourced git members were
 * already in that state (`#1120`). A `Record<PluginDataMethod, …>` inverts it — a member added to
 * {@link PLUGIN_DATA_METHODS} and not given an entry here **does not compile**, so "which members
 * redact" is a question the type answers rather than one a reviewer has to notice.
 *
 * **What the type check does and does not cover, stated because the difference was nearly
 * overstated here.** The annotation is what enforces totality: an *omitted* key is a `TS2739`/`TS2741`
 * at this literal, and that was measured rather than assumed. It is not proof against a cast or an
 * `any` in a later edit, and the runtime case in `pluginDataBridge.test.ts` does **not** close that
 * gap — it drives every member and asserts no answer carries an absolute path, but a member that
 * *fell through* to {@link redactionFor}'s fallback would be redacted by that fallback and pass. So
 * the fallback is why no member is silently unredacted, and the annotation is why no member is
 * silently unlisted; neither one alone is both, and this comment is where that is written down.
 *
 * # The rule the entries follow
 *
 * **Paths are redacted by default; prompts are not.** A pane asking "which rounds did what" should
 * not receive the reader's directory layout to get its answer, and a path is the one field in a
 * projection that is about the *machine* rather than about the conversation — while the prompt is
 * the conversation, and the method that offers it without saying so would be the one that surprises
 * somebody. `redactPrompts` is therefore opt-in per call, per the owner's §11 answer, and the one
 * inversion (`sessions.rounds`, where the prompt is the point of the list) says so where it sits.
 *
 * `prompts` is declared `false` for a member whose shape carries no free text at all: it is the
 * honest value, and it keeps every entry a statement about the member rather than a default.
 */
const PLUGIN_DATA_REDACTIONS: Readonly<Record<PluginDataMethod, (params: Record<string, unknown>) => PluginDataRedaction>> = {
  [PLUGIN_DATA_METHODS.machine]: () => ({ paths: true, prompts: false }),
  [PLUGIN_DATA_METHODS.sessionsList]: (params) => ({ paths: true, prompts: params.redactPrompts === true }),
  [PLUGIN_DATA_METHODS.sessionsSummary]: (params) => ({ paths: true, prompts: params.redactPrompts === true }),
  [PLUGIN_DATA_METHODS.sessionsSubagents]: (params) => ({ paths: true, prompts: params.redactPrompts === true }),
  // A round's whole point is its prompt, so a round list is redacted unless asked otherwise — the
  // opposite default from the session projections, and stated here so the asymmetry reads as the
  // decision it is rather than as an inconsistency.
  [PLUGIN_DATA_METHODS.sessionsRounds]: (params) => ({ paths: true, prompts: params.redactPrompts !== false }),
  /*
    **The one member whose redaction is declared, not applied — and it is a documented gap rather
    than an oversight.** `sessions.events` answers with the daemon's own transcript page, whose
    events are the *vendor's* records: a tool call's arguments, a command line, a path inside an
    agent's message. Redacting those needs a walk over a shape this layer does not own and cannot
    keep up with (`redactEntry`'s comment is the argument against a generic walker), so it is
    deliberately out of scope, stated in the design's §11.1 correction ("nothing redacts paths or
    prompts out of a transcript event on the way through") and carried on `#1103`. What it does not
    do is *claim* a redaction it does not perform: the value here is the truthful one.
  */
  [PLUGIN_DATA_METHODS.sessionsEvents]: () => ({ paths: false, prompts: false }),
  // A plan is the agent's own checklist: no path field and no prompt the reader typed.
  [PLUGIN_DATA_METHODS.sessionsPlan]: () => ({ paths: false, prompts: false }),
  // A loop's `prompt` is text somebody (or the model) wrote, so it follows the session projections:
  // kept unless the caller asks for `redactPrompts`. It carries no path field.
  [PLUGIN_DATA_METHODS.sessionsLoop]: (params) => ({ paths: false, prompts: params.redactPrompts === true }),
  [PLUGIN_DATA_METHODS.presence]: () => ({ paths: true, prompts: false }),
  /*
    **The member `#1120` did not name and the same defect covered.** `vcs.status` is client-sourced,
    so it never took the daemon branch — it was unredacted because the old `switch` had no case for
    it, and it returns `PluginWorktree` rows whose `path` is the checkout directory, absolute. The
    uniform projection alone would not have fixed it; this entry is what does.
  */
  [PLUGIN_DATA_METHODS.vcsStatus]: () => ({ paths: true, prompts: false }),
  [PLUGIN_DATA_METHODS.vcsSummary]: () => ({ paths: true, prompts: false }),
  /*
    A diff is redacted for its `path`-shaped fields, which today are none: `files[].path` is
    **repository-relative** (`git status`'s own spelling — see `git_view.rs`'s module header) and
    nested, so `redactEntry`'s shallow walk does not reach it and must not. Declared anyway, because
    the family's default is paths-redacted and a member that opts out by being written on the daemon
    branch is the defect this table exists to prevent. A diff's *patch* text is not a path.
  */
  [PLUGIN_DATA_METHODS.vcsDiff]: () => ({ paths: true, prompts: false }),
  [PLUGIN_DATA_METHODS.vcsRemote]: () => ({ paths: true, prompts: false }),
};

/** The redaction a method applies — total over the family, so no member is silently unredacted. */
function redactionFor(method: string, params: Record<string, unknown>): PluginDataRedaction {
  const declared = PLUGIN_DATA_REDACTIONS[method as PluginDataMethod];
  // A method outside the family never reaches here (`isPluginDataMethod` gates dispatch), and the
  // redacted direction is the safe one to be wrong in if that ever changes.
  return declared === undefined ? { paths: true, prompts: false } : declared(params);
}

/**
 * Redact one projected entry.
 *
 * Shallow and field-directed on purpose. The shapes here are this layer's own and are known, and a
 * generic recursive walker is a thing that silently stops covering a field somebody adds later.
 *
 * **The one nested case is named rather than walked**, and it is the reason this is not a two-line
 * function: `vcs.summary` answers with `VcsSummaryResult`, whose absolute paths sit one level down
 * inside `repo` (`repo.root`, `repo.mainRoot`) — a shallow walk over the reply's own keys finds
 * neither, and the leak would survive a fix that looked complete. It is spelled out here instead of
 * made generic because the shape it belongs to is a named protocol type with a known field list, and
 * the alternative is a walker whose coverage nobody can check. The test asserts `repo.root`
 * specifically, so a field moved out of `repo` in a later change fails loudly rather than silently.
 *
 * **Nested *list* fields are deliberately not reached**, and for `changes[].path` and
 * `files[].path` that is correctness rather than a gap: both are repository-relative (`git status`'s
 * own spelling — `git_view.rs`'s module header), so applying {@link redactedPath} would turn
 * `crates/a.rs` into `…/a.rs`, a mangled answer about a file that was never about the machine.
 */
function redactEntry(entry: unknown, redaction: PluginDataRedaction): unknown {
  if (entry === null || typeof entry !== "object") return entry;
  const out: Record<string, unknown> = { ...(entry as Record<string, unknown>) };
  if (redaction.paths) {
    /*
      Every absolute path field the family answers with, by the type that declares it:
      `VcsRepoSummary.root`/`mainRoot`, `WorktreeInfo.path`, and the session projections'
      `cwd`/`repoRoot`. `redactedPath` is what decides whether a value actually is one — the guard is
      `isAbsolute` rather than "is a non-empty string", because a relative path here is a value the
      host must pass through rather than fold into a basename it never was.
    */
    for (const key of ["cwd", "repoRoot", "path", "root", "mainRoot"] as const) {
      if (typeof out[key] === "string") out[key] = redactedPath(out[key] as string);
    }
    // `vcs.summary`'s own nesting: see this function's comment.
    const repo = out.repo;
    if (repo !== null && typeof repo === "object") {
      const nested: Record<string, unknown> = { ...(repo as Record<string, unknown>) };
      for (const key of ["root", "mainRoot"] as const) {
        if (typeof nested[key] === "string") nested[key] = redactedPath(nested[key] as string);
      }
      out.repo = nested;
    }
    /*
      **A remote is not always a URL, and the exception is the machine's.** `VcsRemoteResult.remoteUrl`
      is "the origin remote's URL, **verbatim**" because `git remote get-url origin` prints whatever
      the clone was configured with — and for a repository cloned from another directory on this
      machine (or on a share) that is a *filesystem path*: `/home/u/code/x.git`, or the same behind a
      `file://` scheme. Redacting every remote as though it were a path would corrupt the ordinary
      case (`https://github.com/o/r.git` is not the machine's directory layout, and folding it to
      `…/r.git` would break the GitHub link a panel draws); leaving every remote alone leaks the
      layout for the local case. So the decision is per value, and {@link redactedRemote} is where it
      is made.

      `github.owner`/`github.repo` are parsed *from* this URL and carry no path, so they pass through
      as they are. A PR's `url` is the forge's, not the machine's — the same distinction.
    */
    if (typeof out.remoteUrl === "string") out.remoteUrl = redactedRemote(out.remoteUrl);
    /*
      **`error` is deliberately not folded, and this is a stated gap rather than an oversight.** The
      daemon's failures carry `git`'s own stderr as prose (`VcsSummaryResult.error`), and stderr
      quotes paths — `fatal: cannot change to '/Users/someone/deleted': No such file or directory`
      is what a deleted checkout produces. So a forwarded member *can* still hand a frame a path
      through this field, and `redactEntry` cannot close that: the field is a sentence, not a value,
      and there is no rule that finds a path inside one without mangling the rest of it. The honest
      fix is upstream (the daemon reports a code, or bounds what it echoes), and folding prose here
      would be the wrong direction — a mangled error message is a *worse* answer with no privacy gain.
      Found by an independent review of this change; recorded here rather than implied away.
    */
  }
  if (redaction.prompts && typeof out.prompt === "string" && out.prompt.length > 0) out.prompt = "[redacted]";
  // `sessions.loop`'s own nesting, named for the reason `repo` is above: the prompt sits one level
  // down, under `loop`, where the shallow rule would not reach it.
  const loop = out.loop;
  if (redaction.prompts && loop !== null && typeof loop === "object") {
    const nested = loop as Record<string, unknown>;
    if (typeof nested.prompt === "string" && nested.prompt.length > 0) out.loop = { ...nested, prompt: "[redacted]" };
  }
  return out;
}

/**
 * A remote URL with a filesystem path in it redacted, and a network URL left alone.
 *
 * The whole judgement, in one place: a remote names either a **machine** (a local clone, or a
 * `file://` one) or a **host** (`https://`, `ssh://`, `git@host:path`, or a bare `host:path` SCP
 * spelling), and only the first is the directory layout the family withholds by default.
 *
 * The test is the scheme. A remote with an explicit non-`file` scheme is a network URL whatever its
 * path looks like, so `https://example.test/Users/alice/x.git` is left as it is — the path there is
 * the *server's*, and mangling it would break the link rather than hide anything. A `file://` URL
 * carries the local path in its path component, so that component is what gets folded while the
 * scheme is kept, so a reader still learns it is a local checkout. Anything else with no scheme at
 * all is a path if it looks like one and an SCP-style remote (`git@github.com:o/r`) if it does not —
 * and {@link isAbsolutePath} is the same test the rest of this file uses.
 */
function redactedRemote(remote: string): string {
  /*
    **A `file:` URL first, and a Windows drive inside one is a path rather than an authority.** The
    two spellings git produces are `file:///C:/x.git` (an empty authority) and `file://C:\x.git`
    (which a naive split reads as the host `C:\Users\someone` and then leaves alone, leaking the
    tree). Testing for the drive *before* splitting is what makes the second one work; both are
    covered by this branch's cases below.
  */
  const fileUrl = /^file:\/\//i.exec(remote);
  if (fileUrl) {
    const rest = remote.slice(fileUrl[0].length);
    if (/^[A-Za-z]:[\\/]/.test(rest)) return `${fileUrl[0]}${redactedPath(rest)}`;
    const slash = rest.indexOf("/");
    // `file://host` with no path at all: nothing to fold, and inventing a prefix would be worse.
    if (slash === -1) return remote;
    // The authority is kept, so a reader still learns this is a local checkout rather than a forge.
    return `${fileUrl[0]}${rest.slice(0, slash)}${redactedPath(rest.slice(slash))}`;
  }
  /*
    **A drive letter is not a scheme.** `C://x` matches `scheme://` and would be waved through as a
    network URL — a real bypass, since `isAbsolutePath` calls it absolute and the projection would
    otherwise have folded it. Checking the drive first is what closes it.

    **And a scheme is not the only network spelling.** `git@github.com:o/r.git` and `github.com:o/r`
    are SCP-style remotes with no `//` at all; both are hosts, and neither is a path. The test is
    "a single-letter-or-`//` scheme, or an `@`-or-host-shaped prefix before a colon, and not a form
    `isAbsolutePath` recognises" — which is the same question {@link redactedPath} asks, so the two
    cannot disagree about a value.
  */
  const isDrive = /^[A-Za-z]:[\\/]/.test(remote);
  if (!isDrive && /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(remote)) return remote;
  if (!isAbsolutePath(remote) && /^(?:[^/\\@:]+@)?[^/\\@:]+:[^/\\]/.test(remote)) return remote;
  return isAbsolutePath(remote) ? redactedPath(remote) : remote;
}/**
 * An absolute path becomes its last segment: a reader can tell two checkouts apart without the tree
 * above them.
 *
 * **A relative path is returned unchanged, and that is the whole of the guard.** `VcsChange.path`
 * and `VcsDiffFile.path` are repository-relative, so folding one would corrupt an answer about a
 * file rather than withhold anything about the machine — and a plugin drawing "…/a.rs" for a file
 * git called "a.rs" is a wrong answer with no privacy gain. Absolute is the test, not "contains a
 * separator", because `crates/a.rs` has a separator and is not the machine's.
 *
 * Both separators are accepted, and a UNC/`\\server\share` path folds to its last segment like any
 * other — the point is to withhold the tree above, and the tree above a share is still the machine.
 */
function redactedPath(path: string): string {
  /*
    **Decoded first, and the decoded form is what is folded.** A `file://` URL may percent-encode
    its separators — `file:///Users%2Fsomeone%2Fcode%2Fx.git` is a path git accepts, and `%2F` is a
    separator in it — so testing the raw string finds no `/` to split on and returns it whole, with
    the tree above intact. Decoding for the *decision* and for the *fold*, while returning the
    original when the escapes are malformed (`decodeURIComponent` throws on a lone `%`), is what
    makes that case fold rather than leak. A value whose decoded form is not absolute is returned
    exactly as it came, so nothing a reader sees is rewritten on a guess.
  */
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    // A malformed escape is not a reason to leave a path unredacted: fall back to the raw string,
    // which is what the caller would have had before this decode existed.
    decoded = path;
  }
  if (!isAbsolutePath(decoded)) return path;
  const parts = decoded.replace(/[\\/]+$/, "").split(/[\\/]/);
  const name = parts[parts.length - 1];
  return name === undefined || name === "" ? path : `…/${name}`;
}

/**
 * Whether a path is absolute, in either spelling.
 *
 * Hand-rolled rather than `node:path.isAbsolute`, which is host-dependent: it answers by the
 * *client's own* platform, and this decides redaction for a path that came from the **machine's**
 * filesystem. A Windows checkout read from a macOS client must still be recognised as absolute, so
 * all three spellings are checked: a leading separator, a drive letter (`C:\…`, `c:/…`), and a UNC
 * prefix.
 */
function isAbsolutePath(path: string): boolean {
  return /^[\\/]/.test(path) || /^[A-Za-z]:[\\/]/.test(path);
}

function asRecord(params: unknown): Record<string, unknown> {
  return params !== null && typeof params === "object" && !Array.isArray(params) ? params as Record<string, unknown> : {};
}
