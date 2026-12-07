import type { Controller } from "../../store/controller.js";
import type { SessionState } from "../../store/store.js";
import type { StoreApi } from "zustand";

type SyncMethod = { [K in keyof Controller]-?: NonNullable<Controller[K]> extends (...args: never[]) => infer Result ? Result extends Promise<unknown> ? never : K : never }[keyof Controller];
const noop = () => {};
// Keep the return contracts of fire-and-forget commands while the background is suspended.
const suspended: Record<SyncMethod, () => unknown> = {
  spawn: noop, spawnTo: noop, openSession: noop, renameSession: noop, resumeSession: noop,
  setSessionDone: () => false, keepTranscriptCopy: () => false, setLoopStatus: () => false, setGoal: () => false, setGoalStatus: () => false, setLoop: () => false,
  recheckSession: noop, attach: noop, detach: noop, sendInput: noop, removeQueued: noop, clearQueued: noop, flushQueued: noop, steerQueued: noop, deferQueued: noop,
  ptyAttach: () => noop, ptyResync: noop, sendPtyInput: noop, resizePty: noop, enterPtyMode: noop,
  interrupt: noop, refreshMcp: noop, stopSubagent: noop, backgroundSubagent: noop, sendSubagentInput: noop, grantSessionPeer: noop, revokeSessionPeer: noop, restartAgent: noop,
  setModel: noop, rebindModel: noop, setPermissionMode: noop, decide: noop, answerQuestion: noop, takeover: noop, grantRole: noop,
  switchProvider: noop,
  acquireTurn: noop, releaseTurn: noop, addProject: noop, removeProject: noop, reconnectProject: noop,
  listProjects: noop, listWorktrees: noop, mergeWorktree: noop, openReview: noop, dispose: noop, cacheTranscriptView: noop,
  peekSessionRounds: () => undefined, relayCredentialsFor: () => undefined,
};

/** Each connection gets a controller view. Old callbacks cannot borrow a new connection. */
export function scopedSetupController(controller: Controller, store: StoreApi<SessionState>, message: () => string, background = false) {
  let closing = false;
  let mutationsPaused = false;
  let generation = 0;
  const pending = new Set<Promise<unknown>>();
  const mutations = new Set<Promise<unknown>>();
  const listeners = new Set<() => void>();
  const stamp = (s: SessionState) => `${s.active.contextId}/${s.active.workspaceId ?? ""}/${s.connection}/${s.daemonUrl}/${[...(s.contexts.get("local")?.machines.keys() ?? [])][0] ?? ""}/${background && s.quickSetupActive}`;
  let previous = stamp(store.getState());
  const notify = () => { for (const listener of listeners) listener(); };
  const bind = () => {
    const owned = generation;
    const methods = new Map<PropertyKey, unknown>();
    return new Proxy(controller, {
      get(target, property) {
        const value = Reflect.get(target, property) as unknown;
        if (typeof value !== "function") return value;
        if (!methods.has(property)) methods.set(property, (...args: unknown[]) => {
          const s = store.getState();
          const scopeValid = () => background ? !store.getState().quickSetupActive : store.getState().active.contextId === "local";
          const valid = () => !closing && owned === generation && scopeValid();
          const machineCall = /Machine|addDaemonProject|browse|makeDir|writeFile|listDirectory/.test(String(property));
          const mutation = /^(write|install|add|create|remove|move|make|probe|ensure)/.test(String(property));
          const machineId = [...(s.contexts.get("local")?.machines.keys() ?? [])][0];
          if (!valid() || (mutationsPaused && mutation) || (!background && machineCall && (s.connection !== "connected" || (typeof args[0] === "string" && args[0] !== machineId)))) {
            const fallback = suspended[property as SyncMethod];
            return fallback ? fallback() : Promise.reject(new Error(message()));
          }
          const result: unknown = Reflect.apply(value, target, args);
          if (!(result instanceof Promise)) return result;
          const held = result.then((answer: unknown) => {
            if ((owned !== generation && property !== "connect") || !scopeValid()) throw new Error(message());
            return answer;
          });
          pending.add(held);
          if (mutation) mutations.add(held);
          notify();
          const settled = () => { pending.delete(held); mutations.delete(held); notify(); };
          void held.then(settled, settled);
          return held;
        });
        return methods.get(property);
      },
    });
  };
  let view = bind();
  const refresh = (s: SessionState, emit = true) => {
    const next = stamp(s);
    if (previous === next) return;
    previous = next;
    generation += 1;
    view = bind();
    if (emit) notify();
  };
  let unsubscribe: (() => void) | undefined;
  return {
    getController: () => { refresh(store.getState(), false); return view; },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      unsubscribe ??= store.subscribe((s) => refresh(s));
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) { unsubscribe?.(); unsubscribe = undefined; generation += 1; view = bind(); }
      };
    },
    busy: () => mutations.size > 0,
    async drainMutations() {
      mutationsPaused = true;
      await Promise.allSettled([...mutations]);
    },
    resumeMutations: () => { mutationsPaused = false; closing = false; },
    dispose: () => { unsubscribe?.(); unsubscribe = undefined; listeners.clear(); generation += 1; view = bind(); },
    async close() {
      closing = true;
      await Promise.allSettled([...pending]);
    },
  };
}
