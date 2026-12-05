import type { DaemonEventMsg, PluginCallMsg, PluginErrorMsg, PluginEventMsg, PluginMessageMsg, PluginResultMsg } from "@cadre/protocol";
import type { Engine } from "../engine/engine.js";
import { randomPluginToken } from "../workbench/pluginBridge.js";

/**
 * Everything a `plugin.call` and its answer are bound to.
 */
export interface PluginIdentity {
  readonly machineId: string;
  /** Present when the call is scoped to one conversation (an agent tool call during a turn). */
  readonly sessionId?: string;
  readonly workspacePath?: string;
  readonly contextId?: string;
  readonly pluginId: string;
  readonly contributionId: string;
  /** Which open instance of `contributionId` - an editor tab, a mounted widget - this is for. */
  readonly instanceId?: string;
}

/**
 * What every `plugin.error` becomes.
 */
export const PLUGIN_CALL_FAILED_MESSAGE = "The plugin call failed.";

/** The transport refused the command outright - no connection, or one that threw. */
export const PLUGIN_CALL_NOT_SENT_MESSAGE = "The plugin call could not be sent.";

/** No answer within the deadline. Says nothing about whether the daemon ran the method. */
export const PLUGIN_CALL_TIMED_OUT_MESSAGE = "The plugin call timed out.";

/**
 * The connection the call was sent on went away or was replaced. Distinct from a timeout because
 * it is *known* rather than merely elapsed: the answer can no longer arrive, so waiting out the
 * remaining deadline would only make a dead call look busy.
 */
export const PLUGIN_CALL_DISCONNECTED_MESSAGE = "The connection went away before the plugin call answered.";

/** The client was disposed - a pane unmounted, a workbench torn down - with the call in flight. */
export const PLUGIN_CALL_DISPOSED_MESSAGE = "The plugin client was disposed.";

/**
 * An answer arrived quoting a live `requestId` but naming a different machine, session, plugin,
 * contribution or instance. Fail-closed: the pending call is rejected and forgotten rather than
 * left waiting, because whatever produced the mismatch is equally able to produce it again, and a
 * call that keeps waiting after seeing one is a call that can still be answered by the impostor.
 */
export const PLUGIN_CALL_IDENTITY_MISMATCH_MESSAGE = "The plugin call's answer did not match the call.";

/** How long a call waits when the caller names no deadline. */
export const PLUGIN_CALL_DEFAULT_TIMEOUT_MS = 30_000;

interface Pending {
  readonly identity: PluginIdentity;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * A call in flight, for a caller that needs the `requestId` *while* it is in flight.
 */
export interface TrackedCall<T = unknown> {
  /** What the `plugin.call` went out under. Frames belonging to this call quote it. */
  readonly requestId: string;
  /** Settles exactly once, with the same six outcomes {@link PluginClient.call} documents. */
  readonly result: Promise<T>;
  /**
   * Is this call still open - registered, unanswered, and not yet failed?
   */
  readonly active: boolean;
  /**
   * Reject the call now, with `message`. A no-op once it has settled - by an answer, a deadline, a
   * disconnect - so a wrapper that fails a transfer racing its own result cannot overwrite it.
   */
  fail(message: string): void;
}

/** What {@link PluginClient.beginCall} accepts beyond the call itself. */
export interface BeginCallOptions {
  /** Deadline in ms. Non-finite or `<= 0` arms no timer, for a caller that owns its own. */
  timeoutMs?: number;
  /**
   * Run with the freshly minted `requestId` after the pending entry is registered and **before**
   * the command reaches the transport.
   */
  beforeSend?: (requestId: string) => void;
}

/** Does an answer name exactly what the call named, on every field both messages carry? */
function matchesIdentity(identity: PluginIdentity, answer: PluginResultMsg | PluginErrorMsg): boolean {
  return answer.context.machineId === identity.machineId
    && answer.context.sessionId === identity.sessionId
    && answer.context.workspacePath === identity.workspacePath
    && answer.pluginId === identity.pluginId
    && answer.contributionId === identity.contributionId
    && answer.instanceId === identity.instanceId;
}

/**
 * The generic `plugin.call` correlator: one request out, one `plugin.result` or `plugin.error`
 * back, matched by `requestId` *and* by the identity the call was bound to.
 */
export class PluginClient {
  readonly #engine: Engine;
  readonly #pending = new Map<string, Pending>();
  readonly #eventListeners = new Set<(event: PluginEventMsg) => void>();
  readonly #unsubscribeEvent: () => void;
  readonly #unsubscribeStatus: (() => void) | undefined;
  #disposed = false;

  /**
   * Subscribes **once**, in the constructor, and holds the subscription for its whole life.
   */
  constructor(engine: Engine) {
    this.#engine = engine;
    this.#unsubscribeEvent = engine.onEvent((event) => this.#route(event));
    this.#unsubscribeStatus = engine.onStatusChange?.((status) => {
      // Anything but `connected` abandons what is in flight, including `connecting`: the engine
      // announces that on every `connectWith`, *without* de-duplication, exactly so a correlator
      // can learn that the socket its requests were sent on has just been replaced.
      if (status !== "connected") this.#failAll(PLUGIN_CALL_DISCONNECTED_MESSAGE);
    });
  }

  /** How many calls are still waiting. For tests and for a teardown assertion; not a UI signal. */
  get pendingCount(): number {
    return this.#pending.size;
  }

  /**
   * Invoke `method` on the contribution `identity` names, and resolve with whatever
   * `plugin.result` carries.
   */
  async call<T = unknown>(
    identity: PluginIdentity,
    method: string,
    params?: unknown,
    timeoutMs: number = PLUGIN_CALL_DEFAULT_TIMEOUT_MS,
  ): Promise<T> {
    return await this.beginCall<T>(identity, method, params, { timeoutMs }).result;
  }

  /**
   * {@link call}, with the `requestId` handed back while the call is still open.
   *
   * Same wire, same correlation, same six ways to settle - see {@link TrackedCall} for what the
   * extra reach is for and what it deliberately does not offer.
   */
  beginCall<T = unknown>(
    identity: PluginIdentity,
    method: string,
    params?: unknown,
    options: BeginCallOptions = {},
  ): TrackedCall<T> {
    if (this.#disposed) throw new Error(PLUGIN_CALL_DISPOSED_MESSAGE);
    const { timeoutMs = PLUGIN_CALL_DEFAULT_TIMEOUT_MS, beforeSend } = options;
    const requestId = randomPluginToken();
    const command: PluginCallMsg = {
      type: "plugin.call",
      context: {
        machineId: identity.machineId,
        ...(identity.sessionId === undefined ? {} : { sessionId: identity.sessionId }),
        ...(identity.workspacePath === undefined ? {} : { workspacePath: identity.workspacePath }),
      },
      pluginId: identity.pluginId,
      contributionId: identity.contributionId,
      ...(identity.instanceId === undefined ? {} : { instanceId: identity.instanceId }),
      method,
      ...(params === undefined ? {} : { params }),
      requestId,
    };
    // Captured for `active` below: the map itself, because a getter on the returned object literal
    // has its own `this` and cannot reach a private field, and the entry, because identity - not
    // the key - is what tells this call's liveness from a later call's.
    const pendingEntries = this.#pending;
    let entry: Pending | undefined;
    const result = new Promise<T>((resolve, reject) => {
      const pending: Pending = {
        identity,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer: undefined,
      };
      entry = pending;
      // Registered *before* the send, not after: a transport that delivers the answer synchronously
      // (a fake, a loopback) would otherwise route it against an empty map and drop it.
      this.#pending.set(requestId, pending);
      try {
        beforeSend?.(requestId);
      } catch {
        this.#fail(requestId, PLUGIN_CALL_NOT_SENT_MESSAGE);
        return;
      }
      const sent = this.#engine.send(command);
      // ...which is also why the entry is re-read here. If the send already settled this call, it
      // is settled - do not arm a timer for an id nobody holds, and do not overrule the answer with
      // a `sent === false` the transport reported after the fact.
      if (this.#pending.get(requestId) !== pending) return;
      if (!sent) {
        this.#fail(requestId, PLUGIN_CALL_NOT_SENT_MESSAGE);
        return;
      }
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        pending.timer = setTimeout(() => this.#fail(requestId, PLUGIN_CALL_TIMED_OUT_MESSAGE), timeoutMs);
      }
    });
    return {
      requestId,
      result,
      get active(): boolean {
        return entry !== undefined && pendingEntries.get(requestId) === entry;
      },
      fail: (message: string) => this.#fail(requestId, message),
    };
  }

  /**
   * Drop the subscriptions and fail everything still waiting.
   *
   * Idempotent, and terminal: a `call` after this rejects rather than joining a map nothing is
   * listening for answers on any more.
   */
  /**
   * Send a plugin-owned `plugin.message` custom frame (#120). Returns `true` if the transport
   * accepted the frame.
   */
  sendMessage(identity: PluginIdentity, topic: string, payload?: unknown): boolean {
    if (this.#disposed) return false;
    const command: PluginMessageMsg = {
      type: "plugin.message",
      context: {
        machineId: identity.machineId,
        ...(identity.sessionId !== undefined ? { sessionId: identity.sessionId } : {}),
        ...(identity.workspacePath !== undefined ? { workspacePath: identity.workspacePath } : {}),
      },
      pluginId: identity.pluginId,
      contributionId: identity.contributionId,
      ...(identity.instanceId !== undefined ? { instanceId: identity.instanceId } : {}),
      topic,
      ...(payload !== undefined ? { payload } : {}),
    };
    return this.#engine.send(command);
  }

  /**
   * Subscribe to plugin-owned `plugin.event` live broadcasts pushed by daemon plugin workers (#120).
   * Pass `filter` to restrict delivery to a specific plugin, machine, session, or topic.
   */
  onPluginEvent(
    listener: (event: PluginEventMsg) => void,
    filter?: { pluginId?: string; machineId?: string; sessionId?: string; topic?: string },
  ): () => void {
    if (this.#disposed) return () => {};
    const wrapped = filter === undefined
      ? listener
      : (event: PluginEventMsg) => {
          if (filter.pluginId !== undefined && event.pluginId !== filter.pluginId) return;
          if (filter.machineId !== undefined && event.context.machineId !== filter.machineId) return;
          if (filter.sessionId !== undefined && event.context.sessionId !== filter.sessionId) return;
          if (filter.topic !== undefined && event.topic !== filter.topic) return;
          listener(event);
        };
    this.#eventListeners.add(wrapped);
    return () => {
      this.#eventListeners.delete(wrapped);
    };
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#eventListeners.clear();
    this.#unsubscribeEvent();
    this.#unsubscribeStatus?.();
    this.#failAll(PLUGIN_CALL_DISPOSED_MESSAGE);
  }

  #route(event: DaemonEventMsg): void {
    if (event.type === "plugin.event") {
      for (const listener of [...this.#eventListeners]) {
        try {
          listener(event);
        } catch {
          // Isolate subscriber errors so one faulty listener cannot break other subscribers.
        }
      }
      return;
    }
    // The binary seam: `plugin.chunk` and bulk frames are answers this map cannot settle. See the
    // class doc - they get their own correlation, keyed by their own id.
    if (event.type !== "plugin.result" && event.type !== "plugin.error") return;
    const requestId = event.requestId;
    // No `requestId` at all is a broadcast to whoever the identity is *for* - `PluginResult` marks
    // the field optional precisely so a widget mounted after the call can route by identity. This
    // correlator is the by-request half and has nothing to settle.
    if (requestId === undefined) return;
    const pending = this.#pending.get(requestId);
    // Not ours: another correlator's id, a duplicate of an answer already settled, or a stale one
    // from a call that has been failed. Silently ignored - never an error, never a stored frame.
    if (pending === undefined) return;
    if (!matchesIdentity(pending.identity, event)) {
      this.#fail(requestId, PLUGIN_CALL_IDENTITY_MISMATCH_MESSAGE);
      return;
    }
    if (event.type === "plugin.error") {
      // `event.message` is read nowhere, here or anywhere below. See PLUGIN_CALL_FAILED_MESSAGE.
      this.#fail(requestId, PLUGIN_CALL_FAILED_MESSAGE);
      return;
    }
    this.#clear(requestId);
    pending.resolve(event.result);
  }

  #clear(requestId: string): Pending | undefined {
    const pending = this.#pending.get(requestId);
    if (pending === undefined) return undefined;
    if (pending.timer !== undefined) clearTimeout(pending.timer);
    this.#pending.delete(requestId);
    return pending;
  }

  #fail(requestId: string, message: string): void {
    this.#clear(requestId)?.reject(new Error(message));
  }

  #failAll(message: string): void {
    // A snapshot of the keys, because a rejection handler may run synchronously and start another
    // call - which would otherwise be swept up by the iteration that provoked it.
    for (const requestId of [...this.#pending.keys()]) this.#fail(requestId, message);
  }
}
