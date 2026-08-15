/**
 * One live layer, zero or more ingresses.
 *
 * `attachLive` used to *be* the live layer: it built the state, subscribed the REST bridges and
 * registered socket.io's handlers in one call. With a second wire arriving (architecture §8.3, raw
 * WebSocket served concurrently with socket.io), those are three different lifetimes — the state and
 * the bridges are per *relay*, the handlers are per *ingress* — so the runtime is now the thing that
 * exists once and the ingresses attach to it.
 *
 * Sharing one runtime is not an optimisation, it is the correctness requirement. Rooms span
 * ingresses: during a migration the ordinary case is a client on the raw path driving a machine
 * whose uplink is still on socket.io, so `uplink:<id>` has to mean the same room to both. It does,
 * because both register with the same {@link CompositeHub}. The same goes for the machine
 * connection counter behind `registry.machine.online`/`.offline`, which lives in the core: a daemon
 * that reconnects on the other wire must not be announced twice.
 */
import { createLiveCore, disconnectPrincipalIn, type LiveCore, type LiveDeps } from "./live-core.js";
import { CompositeHub } from "./live-hub.js";

export type LiveRuntime = {
  /** Where ingresses register themselves, and the only fan-out path the core has. */
  readonly hub: CompositeHub;
  readonly core: LiveCore;
  /**
   * §4.3's second half, across every attached ingress.
   *
   * Prefer this to the `io`-taking `disconnectPrincipal` in `live.ts`: that one can only see
   * socket.io's connections, so on a dual-stack relay it would leave a revoked principal's
   * raw-WebSocket connections live.
   */
  disconnectPrincipal: (principal: { kind: string; id: string }, floor: number, event: unknown) => Promise<number>;
};

/**
 * Build the live layer. Subscribes `deps.shareEvents` / `deps.orgEvents` — **call at most once per
 * emitter pair**, or every REST-originated event is forwarded twice.
 */
export const createLiveRuntime = (deps: LiveDeps): LiveRuntime => {
  const hub = new CompositeHub();
  const core = createLiveCore(hub, deps);
  return {
    hub,
    core,
    disconnectPrincipal: (principal, floor, event) => disconnectPrincipalIn(hub, principal, floor, event),
  };
};
