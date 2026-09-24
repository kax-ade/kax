# Relay Offline Mode Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make a relay workspace usable while its relay is unreachable — cached remote machines and sessions render read-only, the local machine keeps working through a direct loopback dial to its daemon, and every relay-dependent control is disabled in place under one "Relay network disconnected" bar.

**Architecture:** Relay reachability becomes a per-context state driven by the relay registry (the one component that already has both a snapshot fetch and a long-lived socket). A snapshot of machines/sessions/projects/org — plus per-session transcripts — is persisted through the existing `ConfigStore` seam and seeded into the context before the dial. While offline, `MultiMachineTransport`'s existing `clientFactory` hook returns a plain loopback `WebSocketTransportClient` for the one machine that can be reached without the relay: the box the user is sitting at, identified by the daemon's own `(relayUrl, machineId)` binding.

**Tech Stack:** TypeScript, React, zustand (`packages/client`), `@cadre/transport`, vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-09-10-relay-offline-mode-design.md`

---

## File Structure

| File | Responsibility |
|---|---|
| `packages/transport/src/multi-machine.ts` | `clientFactory` may return `undefined` = "use the default relay client" (modify, ~2 lines) |
| `packages/client/src/store/context.ts` | `RelayReachability` type, `RelayContext.relayReachability`/`seededMachines`/`snapshotTakenAt`, projection, `selectRelayOffline`, `selectBoundLocalMachineId` |
| `packages/client/src/store/store.ts` | `setRelayReachability`, `seedRelaySnapshot`, `markMachinesSeeded`, `setDaemonBindings`, `daemonBindings` root field |
| `packages/client/src/relay/registry.ts` | `onReachability` callback |
| `packages/client/src/store/relaySnapshot.ts` | **new** — the persisted snapshot + transcript cache over `ConfigStore` |
| `packages/client/src/store/controller.ts` | seed on context switch, snapshot writer, loopback bypass in `reconcileFanout`, swap on recovery, mark seeded on drop |
| `packages/client/src/components/AppShell.tsx` | forward `onReachability`, mirror daemon bindings into the store, mount the bar |
| `packages/client/src/components/RelayOfflineBar.tsx` | **new** — the one indicator |
| `packages/client/src/components/relayOffline.ts` | **new** — `useRelayOffline()` + the shared tooltip key, so every gated surface reads one thing |
| `packages/client/src/components/SessionPanel.tsx` | the `relay-offline` composer rung |
| `packages/client/src/components/MachineRowMarks.tsx`, `MachineNewChatButton.tsx` | the "cached" mark; New Chat already gated on `known` |
| `packages/client/src/i18n/catalogs/{en,zh-CN}/connection.ts` | the new strings (both, or the type check fails) |

---

## Task 1: `clientFactory` may decline

**Files:**
- Modify: `packages/transport/src/multi-machine.ts:23` (the option's type), `:568-581` (`createClient`)
- Test: `packages/transport/src/multi-machine.test.ts`

- [ ] **Step 1: Write the failing test**

Append inside the existing top-level `describe` in `multi-machine.test.ts`:

```ts
it("falls through to the default client when the factory declines", async () => {
  const built: string[] = [];
  const transport = new MultiMachineTransport({
    relayUrl: "https://relay.test",
    identity: { userId: "u1", publicKey: "pk", secretKey: "sk" },
    // Only m1 is ours; m2 must reach the RelayTransportClient default, which will fail to dial
    // against a relay that does not exist - and a recorded dial failure is proof it tried.
    clientFactory: (machineId) => {
      built.push(machineId);
      return machineId === "m1" ? new FakeClient() : undefined;
    },
    fetchImpl: (async () => new Response("no", { status: 500 })) as unknown as typeof fetch,
  });
  await transport.connect();
  await transport.addMachine("m1");
  await transport.addMachine("m2");
  expect(built).toEqual(["m1", "m2"]);
  expect(transport.connectedMachines()).toEqual(["m1"]);
  expect(transport.machineDialFailure("m2")).toBeDefined();
});
```

`FakeClient` is the test file's existing fake (`multi-machine.test.ts:21`); reuse it rather than
writing another. If its constructor takes arguments, pass whatever the neighbouring cases pass.

- [ ] **Step 2: Run it and watch it fail**

```sh
pnpm --filter @cadre/transport exec vitest run src/multi-machine.test.ts -t "declines"
```

Expected: a TypeScript error on `return … : undefined` (the option is typed
`(machineId: string) => SessionTransport`), or a runtime failure where `m2` never reaches the
default.

- [ ] **Step 3: Widen the option and the call site**

`packages/transport/src/multi-machine.ts:23`:

```ts
  /**
   * Build the client for one machine, or return `undefined` to take the relay default.
   *
   * The `undefined` arm is what lets a caller override **one** member without reimplementing the
   * pool's own dial for the rest: the offline mode dials the machine the user is sitting at over
   * loopback while every other member stays a `RelayTransportClient`. A factory that had to answer
   * for every machine would have to build relay clients itself, duplicating the option plumbing
   * below and drifting from it.
   */
  clientFactory?: (machineId: string) => SessionTransport | undefined;
```

`:568-569` needs no change — it is already `this.options.clientFactory?.(machineId) ?? new
RelayTransportClient({…})`, and `?? ` handles a returned `undefined` exactly as it handles an
absent factory. Confirm that by reading the line; if it uses `||` or an `if`, make it `??`.

- [ ] **Step 4: Run it and watch it pass**

```sh
pnpm --filter @cadre/transport exec vitest run src/multi-machine.test.ts
```

Expected: all cases pass.

- [ ] **Step 5: Commit**

```sh
git add packages/transport/src/multi-machine.ts packages/transport/src/multi-machine.test.ts
git commit -m "feat(transport): let a clientFactory decline one machine"
```

---

## Task 2: Relay reachability state

**Files:**
- Modify: `packages/client/src/store/context.ts` (type, `RelayContext`, `emptyContext`, `ActiveProjection`, `projectActive`, two selectors)
- Modify: `packages/client/src/store/store.ts` (`SessionState.daemonBindings`, `setRelayReachability`, `setDaemonBindings`)
- Test: `packages/client/src/store/context.test.ts`

- [ ] **Step 1: Write the failing tests**

Append to `context.test.ts`:

```ts
describe("relay reachability", () => {
  it("is unknown for a fresh relay context and never offline for a local one", () => {
    const relay = emptyContext("relay", "srv1");
    expect(relay.relayReachability).toBe("unknown");
    const contexts = new Map([["local", emptyContext("local", "local")]]);
    expect(selectRelayOffline({ active: { contextId: "local" }, contexts })).toBe(false);
  });

  it("is offline only when a relay context says so", () => {
    const ctx = { ...emptyContext("relay", "srv1"), relayReachability: "offline" as const };
    const contexts = new Map([["srv1", ctx]]);
    expect(selectRelayOffline({ active: { contextId: "srv1" }, contexts })).toBe(true);
    const unknown = new Map([["srv1", emptyContext("relay", "srv1")]]);
    expect(selectRelayOffline({ active: { contextId: "srv1" }, contexts: unknown })).toBe(false);
  });

  it("names this machine from the daemon binding for the active relay", () => {
    const state = {
      active: { contextId: "srv1" },
      contexts: new Map([["srv1", { ...emptyContext("relay", "srv1"), relayUrl: "https://relay.test" }]]),
      daemonBindings: [
        { relayUrl: "https://other.test", machineId: "wrong" },
        // Trailing slash: `sameRelay` ignores it, and a binding written by the CLI may carry one.
        { relayUrl: "https://relay.test/", machineId: "right" },
      ],
    };
    expect(selectBoundLocalMachineId(state)).toBe("right");
  });

  it("names nothing when the daemon has not answered or is bound elsewhere", () => {
    const base = {
      active: { contextId: "srv1" },
      contexts: new Map([["srv1", { ...emptyContext("relay", "srv1"), relayUrl: "https://relay.test" }]]),
    };
    expect(selectBoundLocalMachineId({ ...base, daemonBindings: undefined })).toBeUndefined();
    expect(selectBoundLocalMachineId({ ...base, daemonBindings: [] })).toBeUndefined();
    // The local context has one machine and it is already called "This machine".
    expect(selectBoundLocalMachineId({
      active: { contextId: "local" },
      contexts: new Map([["local", emptyContext("local", "local")]]),
      daemonBindings: [{ relayUrl: "https://relay.test", machineId: "right" }],
    })).toBeUndefined();
  });
});
```

Add `selectRelayOffline`, `selectBoundLocalMachineId` to the file's existing import from
`./context.js`.

- [ ] **Step 2: Run and watch it fail**

```sh
pnpm --filter @cadre/client exec vitest run src/store/context.test.ts -t "relay reachability"
```

Expected: FAIL — `selectRelayOffline is not a function`.

- [ ] **Step 3: Implement in `context.ts`**

After `ConnectionState` (`context.ts:49`):

```ts
/**
 * Whether the **relay** behind a context can be reached — a different question from
 * {@link ConnectionState}, which is about the transport engine.
 *
 * The two came apart because a fan-out reports `connected` the instant its pool is built
 * (`MultiMachineTransport.connect()` is a no-op), so a relay context whose relay was down showed a
 * green dot for the life of the window. This is the axis the offline bar, the cache seeding and the
 * relay-only gating read.
 *
 * `unknown` until the first answer, and it is not a synonym for `offline`: a boot that flashed
 * "disconnected" for the length of one HTTP round trip would put the bar on screen on every launch.
 */
export type RelayReachability = "unknown" | "online" | "offline";
```

On `RelayContext`, after `connectionError` (`context.ts:155`):

```ts
  /** See {@link RelayReachability}. Written only for a relay context; `"unknown"` on the local one. */
  relayReachability: RelayReachability;
  /** Epoch ms of the first `offline` in the current outage; cleared on `online`. */
  relayOfflineSince?: number;
  /**
   * Machines in {@link machines} that came from a **persisted snapshot** rather than from the relay.
   *
   * A seeded row is a report, not an offer: nothing has confirmed it exists right now, its
   * capabilities are as stale as the snapshot, and the reconciler must not dial it (there is no
   * relay to dial through). Cleared wholesale by `setMachines`, because a live roster supersedes
   * every seeded fact in one answer.
   */
  seededMachines: Set<string>;
  /** When the seeded/stale data was recorded, for the bar's "as of" line. */
  snapshotTakenAt?: number;
```

In `emptyContext`, beside `connection: "disconnected"`:

```ts
    relayReachability: "unknown",
    seededMachines: new Set<string>(),
```

On `ActiveProjection`, after `connectionError`:

```ts
  /** See {@link RelayReachability}. */
  relayReachability: RelayReachability;
  /** See {@link RelayContext.seededMachines}. */
  seededMachines: Set<string>;
  /** See {@link RelayContext.snapshotTakenAt}. */
  snapshotTakenAt?: number;
```

In `projectActive`'s no-context branch: `relayReachability: "unknown", seededMachines: new
Set<string>(),`. In its main return: `relayReachability: context.relayReachability,
relayOfflineSince: context.relayOfflineSince, seededMachines: context.seededMachines,
snapshotTakenAt: context.snapshotTakenAt,` — and add `relayOfflineSince?: number` to
`ActiveProjection` too.

Then the two selectors, at the end of the file:

```ts
/**
 * **The relay behind the active context cannot be reached right now.**
 *
 * The single gate every relay-only surface reads, so a new one has one thing to ask rather than a
 * condition to re-derive. `relayScoped` is half of it on purpose: the local context has no relay, so
 * a relay outage must never disable the machine the user is sitting at (the rule
 * {@link ActiveProjection.relayScoped} exists to state).
 */
export function selectRelayOffline(state: {
  active: ActiveScope;
  contexts: Map<ContextId, RelayContext>;
}): boolean {
  const context = state.contexts.get(state.active.contextId);
  return context?.kind === "relay" && context.relayReachability === "offline";
}

/**
 * **Which relay-minted machine id names the box this window is running on**, for the active relay.
 *
 * The same answer `useThisMachineId` renders a badge from, in a form the controller can read: the
 * reconciler is not a component and cannot call a hook. One binding per relay the daemon is enrolled
 * with, so a box enrolled with two relays is correctly a different machine on each
 * (`daemon/enrolment.ts`).
 *
 * `undefined` for the local context (one machine, already named "This machine"), and `undefined`
 * whenever the daemon has not answered, is too old to report bindings, or is not enrolled with this
 * relay. That is the honest answer and it costs a feature rather than a wrong one: a guess here would
 * dial somebody else's machine id at a loopback socket.
 */
export function selectBoundLocalMachineId(state: {
  active: ActiveScope;
  contexts: Map<ContextId, RelayContext>;
  daemonBindings?: readonly { relayUrl: string; machineId: string }[];
}): string | undefined {
  const context = state.contexts.get(state.active.contextId);
  if (context?.kind !== "relay") return undefined;
  const relayUrl = context.relayUrl;
  if (relayUrl === undefined) return undefined;
  return state.daemonBindings?.find((binding) => sameRelay(binding.relayUrl, relayUrl))?.machineId;
}
```

Import `sameRelay` from `../daemon/enrolment.js` at the top of `context.ts`.

- [ ] **Step 4: Implement in `store.ts`**

On `SessionState`, beside `machineDialFailures` (`store.ts:475`):

```ts
  /**
   * The `(relayUrl, machineId)` bindings the local daemon reports, mirrored out of the probe.
   *
   * Store state rather than a hook read, because the fan-out reconciler needs it and is not a
   * component. `undefined` means "the daemon has not answered" — distinct from `[]`, "answered and
   * is enrolled with nothing", exactly the distinction `daemon/enrolment.ts` draws.
   *
   * Not persisted: it is a fact about a running process, and a remembered one would name a machine
   * this box is no longer enrolled as.
   */
  daemonBindings?: readonly { relayUrl: string; machineId: string }[];
```

Actions on the same interface:

```ts
  /** See {@link RelayReachability}. Stamps `relayOfflineSince` on the first `offline`. */
  setRelayReachability(state: RelayReachability, contextId?: ContextId): void;
  /** Mirror the local daemon's bindings in. See {@link SessionState.daemonBindings}. */
  setDaemonBindings(bindings: readonly { relayUrl: string; machineId: string }[] | undefined): void;
```

Implementations beside `setConnection` (`store.ts:2119`):

```ts
    setRelayReachability: (reachability, contextId) => {
      const target = contextId ?? get().active.contextId;
      get().patchContext(target, (ctx) => {
        if (ctx.kind !== "relay") return UNCHANGED;
        if (ctx.relayReachability === reachability) return UNCHANGED;
        ctx.relayReachability = reachability;
        if (reachability === "offline") {
          // Stamped once per outage, not per event: the registry socket can report several failures
          // while it backs off, and re-stamping would make "last synced" walk forward during an
          // outage in which nothing was synced.
          ctx.relayOfflineSince ??= Date.now();
        } else {
          ctx.relayOfflineSince = undefined;
        }
      });
    },
    setDaemonBindings: (bindings) => {
      // Value-compared, because the probe polls every 10s and a fresh array of identical bindings
      // would publish a store update - and the fan-out reconciler runs on every store update.
      const held = get().daemonBindings;
      if (held === bindings) return;
      if (held !== undefined && bindings !== undefined
        && held.length === bindings.length
        && held.every((b, i) => b.relayUrl === bindings[i].relayUrl && b.machineId === bindings[i].machineId)) return;
      set({ daemonBindings: bindings });
    },
```

Check how `patchContext` signals "no change" in this file — the `setMachineModels` body above uses
`return UNCHANGED`. Use whatever that file's mechanism actually is.

`setMachines` must clear the seeded set, since a live roster supersedes it. Inside its
`patchContext` callback, beside the `ctx.machines = new Map(...)` line:

```ts
        // A live roster supersedes every seeded fact in one answer, so the set empties here rather
        // than being pruned row by row. A machine that is *still* absent from the relay's answer is
        // gone, not cached.
        if (ctx.seededMachines.size > 0) ctx.seededMachines = new Set<string>();
```

- [ ] **Step 5: Run and watch it pass**

```sh
pnpm --filter @cadre/client exec vitest run src/store/context.test.ts src/store/store.test.ts
```

Expected: PASS.

- [ ] **Step 6: Typecheck**

```sh
pnpm --filter @cadre/client exec tsc -b --force
```

Expected: clean. (`tsc -b` alone prints stale cached results — see the repo note.)

- [ ] **Step 7: Commit**

```sh
git add packages/client/src/store/context.ts packages/client/src/store/store.ts packages/client/src/store/context.test.ts
git commit -m "feat(desktop): model relay reachability apart from the transport state"
```

---

## Task 3: The registry reports reachability

**Files:**
- Modify: `packages/client/src/relay/registry.ts`
- Test: `packages/client/src/relay/registry.test.ts`

- [ ] **Step 1: Write the failing test**

Append to `registry.test.ts` (reuse the file's existing fake socket / fetch helpers — read the top
of the file first and follow its shape):

```ts
describe("reachability", () => {
  it("reports online when the snapshot lands and offline when every attempt fails", async () => {
    const seen: string[] = [];
    const failing = createRelayRegistry({
      ...baseOptions(),
      onReachability: (state) => seen.push(state),
      fetchImpl: (async () => new Response("no", { status: 500 })) as unknown as typeof fetch,
      retry: { attempts: 2, baseMs: 0 },
      sleepImpl: async () => undefined,
    });
    await expect(failing.start()).rejects.toThrow();
    expect(seen).toEqual(["offline"]);
  });

  it("reports offline when the event socket drops, and online when it comes back", async () => {
    const seen: string[] = [];
    const socket = new FakeSocket();
    const registry = createRelayRegistry({
      ...baseOptions(),
      onReachability: (state) => seen.push(state),
      socketFactory: () => socket,
    });
    await registry.start();
    expect(seen).toEqual(["online"]);
    socket.emit("disconnect", "transport close");
    expect(seen).toEqual(["online", "offline"]);
    socket.emit("connect");
    expect(seen).toEqual(["online", "offline", "online"]);
  });
});
```

- [ ] **Step 2: Run and watch it fail**

```sh
pnpm --filter @cadre/client exec vitest run src/relay/registry.test.ts -t reachability
```

Expected: FAIL — nothing pushes to `seen`.

- [ ] **Step 3: Implement**

Add to `RelayRegistryOptions` (after `onRegistryEvent`, `registry.ts:10`):

```ts
  /**
   * Whether the relay can be reached, as this registry learns it.
   *
   * The registry is the authority because it is the only per-relay component with **both** halves of
   * the answer: an HTTP snapshot that either lands or exhausts its retries, and a long-lived socket
   * whose own redial reports coming back. A second probe beside it could disagree with it, and the
   * two would then need a tie-break nobody could justify.
   *
   * Optional, so every existing caller and every test compiles unchanged.
   */
  onReachability?(state: RelayReachability): void;
```

Import the type from `../store/context.js`. Then, in the body:

```ts
  const reachable = (state: RelayReachability): void => {
    // Guarded by generation like every other publish here: a registry that has been stopped, or
    // superseded by a later `start`, must not report on a relay nobody is looking at.
    options.onReachability?.(state);
  };
```

Call it: `reachable("online")` immediately after `options.onMachines(machines)` in `start` and in
`refresh`; `reachable("offline")` immediately before `throw error` on the last attempt. In
`openSocket`, after the `registry` handler is installed:

```ts
    // The socket's own redial is what recovery rides on (it re-mints a token per attempt), so these
    // two events are the whole of the live signal - no polling, no second probe.
    socket.on("connect", () => reachable("online"));
    socket.on("disconnect", () => reachable("offline"));
    socket.on("connect_error", () => reachable("offline"));
```

- [ ] **Step 4: Run and watch it pass**

```sh
pnpm --filter @cadre/client exec vitest run src/relay/registry.test.ts
```

- [ ] **Step 5: Commit**

```sh
git add packages/client/src/relay/registry.ts packages/client/src/relay/registry.test.ts
git commit -m "feat(desktop): have the relay registry report reachability"
```

---

## Task 4: The snapshot cache

**Files:**
- Create: `packages/client/src/store/relaySnapshot.ts`
- Test: `packages/client/src/store/relaySnapshot.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import { describe, expect, it } from "vitest";
import { createRelaySnapshotStore, SNAPSHOT_MAX_SESSIONS, TRANSCRIPT_MAX_EVENTS } from "./relaySnapshot.js";
import type { ConfigStore } from "./configStore.js";

function fakeStore(external = true): ConfigStore & { docs: Map<string, string> } {
  const docs = new Map<string, string>();
  return {
    docs,
    external,
    async read(name) { return docs.get(name); },
    async write(name, body) { docs.set(name, body); },
    async list(prefix) {
      return [...docs].filter(([n]) => n.startsWith(`${prefix}/`)).map(([name, contents]) => ({ name, contents }));
    },
    async remove(name) { docs.delete(name); },
    async importLegacyThemes() { return 0; },
  };
}

const snapshot = { version: 1 as const, takenAt: 1_000, machines: [], sessions: {}, projects: {} };

describe("relay snapshot store", () => {
  it("round-trips a snapshot per server", async () => {
    const cfg = fakeStore();
    const store = createRelaySnapshotStore(cfg);
    await store.save("srv1", snapshot);
    expect(await store.load("srv1")).toEqual(snapshot);
    expect(await store.load("srv2")).toBeUndefined();
  });

  it("discards a document from a future version rather than half-reading it", async () => {
    const cfg = fakeStore();
    await cfg.write("snapshots/srv1", JSON.stringify({ ...snapshot, version: 99 }));
    expect(await createRelaySnapshotStore(cfg).load("srv1")).toBeUndefined();
  });

  it("discards unparseable JSON", async () => {
    const cfg = fakeStore();
    await cfg.write("snapshots/srv1", "{not json");
    expect(await createRelaySnapshotStore(cfg).load("srv1")).toBeUndefined();
  });

  it("keeps only the newest events of a transcript", async () => {
    const cfg = fakeStore();
    const store = createRelaySnapshotStore(cfg);
    const events = Array.from({ length: TRANSCRIPT_MAX_EVENTS + 10 }, (_, i) => ({ seq: i } as never));
    await store.saveTranscript("srv1", "m1", "s1", { takenAt: 1, events });
    const held = await store.loadTranscript("srv1", "m1", "s1");
    expect(held?.events).toHaveLength(TRANSCRIPT_MAX_EVENTS);
    // The *newest* survive: an offline reader wants the end of the conversation, not its opening.
    expect((held?.events.at(-1) as { seq: number }).seq).toBe(TRANSCRIPT_MAX_EVENTS + 9);
  });

  it("writes no transcript when the config store is not external", async () => {
    const cfg = fakeStore(false);
    await createRelaySnapshotStore(cfg).saveTranscript("srv1", "m1", "s1", { takenAt: 1, events: [] });
    expect(cfg.docs.size).toBe(0);
  });

  it("prunes transcripts outside the keep list", async () => {
    const cfg = fakeStore();
    const store = createRelaySnapshotStore(cfg);
    await store.saveTranscript("srv1", "m1", "keep", { takenAt: 1, events: [] });
    await store.saveTranscript("srv1", "m1", "drop", { takenAt: 1, events: [] });
    await store.prune("srv1", [["m1", "keep"]]);
    expect(await store.loadTranscript("srv1", "m1", "keep")).toBeDefined();
    expect(await store.loadTranscript("srv1", "m1", "drop")).toBeUndefined();
  });

  it("clears everything for one server and nothing for another", async () => {
    const cfg = fakeStore();
    const store = createRelaySnapshotStore(cfg);
    await store.save("srv1", snapshot);
    await store.saveTranscript("srv1", "m1", "s1", { takenAt: 1, events: [] });
    await store.save("srv2", snapshot);
    await store.clear("srv1");
    expect(await store.load("srv1")).toBeUndefined();
    expect(await store.loadTranscript("srv1", "m1", "s1")).toBeUndefined();
    expect(await store.load("srv2")).toEqual(snapshot);
  });

  it("swallows a failed write rather than rejecting into a caller that cannot report it", async () => {
    const cfg = fakeStore();
    cfg.write = async () => { throw new Error("disk full"); };
    await expect(createRelaySnapshotStore(cfg).save("srv1", snapshot)).resolves.toBeUndefined();
  });
});
```

- [ ] **Step 2: Run and watch it fail**

```sh
pnpm --filter @cadre/client exec vitest run src/store/relaySnapshot.test.ts
```

Expected: FAIL — module not found.

- [ ] **Step 3: Implement `relaySnapshot.ts`**

```ts
/**
 * **What a relay context looked like the last time its relay answered**, so a client whose relay is
 * unreachable can still show the machines and conversations the user came to look at.
 *
 * # Why this is a cache and not a source
 *
 * A live answer always wins. `seedRelaySnapshot` applies this only into a context whose maps are
 * still empty, and `setMachines` throws the whole seeded set away on the first roster push. The
 * alternative - merging - cannot express "this machine is gone", because a machine removed from the
 * relay is exactly a machine absent from the new answer and present in the old one.
 *
 * # Two document families, and why transcripts are the second
 *
 * The roster is small, bounded by the workspace, and worth writing on every change. A transcript is
 * neither, so it is written per session, only for sessions a panel actually opened, capped, and
 * pruned - and skipped entirely where `ConfigStore` is `localStorage` (a browser tab has a ~5 MiB
 * quota for *all* of CADRE's config, and one long conversation would eat it).
 *
 * # Every failure here is swallowed
 *
 * A cache that cannot be written must not become a product error: the in-memory state is unaffected
 * and the user's next action is unrelated to the disk. Disk-full is a real condition on this
 * machine, not a hypothetical one.
 */

import type { SessionEventMsg } from "@cadre/protocol";
import type { MachineInfo, ProjectInfo, SessionSummary } from "@cadre/protocol";
import type { OrgTree } from "./context.js";
import type { ConfigStore } from "./configStore.js";

/** Bumped when the shape changes incompatibly; a document from another version is discarded. */
export const SNAPSHOT_VERSION = 1;
/** Newest events kept per cached transcript. Enough to read the end of a conversation. */
export const TRANSCRIPT_MAX_EVENTS = 2_000;
/** Cached transcripts kept per relay, newest-written first. */
export const SNAPSHOT_MAX_SESSIONS = 50;
const SNAPSHOT_PREFIX = "snapshots";
const TRANSCRIPT_PREFIX = "relay-transcripts";

export interface RelaySnapshot {
  version: typeof SNAPSHOT_VERSION;
  /** Epoch ms this was recorded, for the bar's "as of" line. */
  takenAt: number;
  machines: MachineInfo[];
  /** By `machineId`, matching how the roster is keyed. */
  sessions: Record<string, SessionSummary[]>;
  projects: Record<string, ProjectInfo[]>;
  org?: OrgTree;
}

export interface CachedTranscript {
  takenAt: number;
  events: SessionEventMsg[];
}

export interface RelaySnapshotStore {
  load(serverId: string): Promise<RelaySnapshot | undefined>;
  save(serverId: string, snapshot: RelaySnapshot): Promise<void>;
  loadTranscript(serverId: string, machineId: string, sessionId: string): Promise<CachedTranscript | undefined>;
  saveTranscript(serverId: string, machineId: string, sessionId: string, transcript: CachedTranscript): Promise<void>;
  /** Drop every cached transcript for this relay outside `keep`. */
  prune(serverId: string, keep: readonly (readonly [string, string])[]): Promise<void>;
  clear(serverId: string): Promise<void>;
}

/**
 * A document name is not a path (`configStore.ts`): the Rust side refuses anything that is not one
 * or two `[A-Za-z0-9._-]` segments. Ids are cuids and relay-minted, but this client does not get to
 * *assume* that about a value it persists under, so anything else is folded to `_`.
 */
function segment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_");
}

export function createRelaySnapshotStore(config: ConfigStore): RelaySnapshotStore {
  const snapshotDoc = (serverId: string) => `${SNAPSHOT_PREFIX}/${segment(serverId)}`;
  const transcriptDoc = (serverId: string, machineId: string, sessionId: string) =>
    `${TRANSCRIPT_PREFIX}/${segment(serverId)}.${segment(machineId)}.${segment(sessionId)}`;

  async function readJson<T>(name: string): Promise<T | undefined> {
    try {
      const body = await config.read(name);
      if (body === undefined) return undefined;
      return JSON.parse(body) as T;
    } catch {
      // A corrupt document is discarded, never repaired: what it held was a copy of something the
      // relay can send again.
      return undefined;
    }
  }

  async function writeJson(name: string, value: unknown): Promise<void> {
    try {
      await config.write(name, JSON.stringify(value));
    } catch {
      // See the header: a cache write is never a user-visible failure.
    }
  }

  return {
    async load(serverId) {
      const held = await readJson<RelaySnapshot>(snapshotDoc(serverId));
      if (held === undefined || held.version !== SNAPSHOT_VERSION) return undefined;
      // Shape-checked no further on purpose: everything below is redrawn from the store, and a
      // malformed field costs one stale row rather than a boot failure. The version gate is what
      // stops a *differently* shaped document being read at all.
      return held;
    },
    async save(serverId, snapshot) {
      await writeJson(snapshotDoc(serverId), snapshot);
    },
    async loadTranscript(serverId, machineId, sessionId) {
      return readJson<CachedTranscript>(transcriptDoc(serverId, machineId, sessionId));
    },
    async saveTranscript(serverId, machineId, sessionId, transcript) {
      // Browser mode caches metadata only. See the header.
      if (!config.external) return;
      const events = transcript.events.length > TRANSCRIPT_MAX_EVENTS
        // The *newest*: an offline reader is coming back to the end of a conversation.
        ? transcript.events.slice(-TRANSCRIPT_MAX_EVENTS)
        : transcript.events;
      await writeJson(transcriptDoc(serverId, machineId, sessionId), { ...transcript, events });
    },
    async prune(serverId, keep) {
      if (!config.external) return;
      const wanted = new Set(keep.map(([machineId, sessionId]) => transcriptDoc(serverId, machineId, sessionId)));
      const mine = `${TRANSCRIPT_PREFIX}/${segment(serverId)}.`;
      try {
        for (const { name } of await config.list(TRANSCRIPT_PREFIX)) {
          if (!name.startsWith(mine) || wanted.has(name)) continue;
          await config.remove(name);
        }
      } catch {
        // Nothing to report: an unpruned document costs disk, not correctness.
      }
    },
    async clear(serverId) {
      const mine = `${TRANSCRIPT_PREFIX}/${segment(serverId)}.`;
      try {
        await config.remove(snapshotDoc(serverId));
        for (const { name } of await config.list(TRANSCRIPT_PREFIX)) {
          if (name.startsWith(mine)) await config.remove(name);
        }
      } catch {
        // As above.
      }
    },
  };
}
```

Check `ConfigStore.list`'s exact return shape (`configStore.ts:57` — `{ name, contents }[]`) and
whether `name` comes back prefixed or bare; if bare, compare against the bare form instead. Adjust
the test's fake to match reality rather than adjusting reality to match the fake.

- [ ] **Step 4: Run and watch it pass**

```sh
pnpm --filter @cadre/client exec vitest run src/store/relaySnapshot.test.ts
```

- [ ] **Step 5: Commit**

```sh
git add packages/client/src/store/relaySnapshot.ts packages/client/src/store/relaySnapshot.test.ts
git commit -m "feat(desktop): persist a relay snapshot for offline reading"
```

---

## Task 5: Seed, record, and mark stale

**Files:**
- Modify: `packages/client/src/store/store.ts` (`seedRelaySnapshot`)
- Modify: `packages/client/src/store/controller.ts` (seed on switch, writer subscription, mark seeded on drop)
- Test: `packages/client/src/store/relaySnapshot.seed.test.ts` (new)

- [ ] **Step 1: Write the failing test**

```ts
import { describe, expect, it } from "vitest";
import { createSessionStore } from "./store.js";     // follow the file's real factory name
import { emptyContext } from "./context.js";

const machine = { machineId: "m1", name: "workstation", online: true } as never;

describe("seedRelaySnapshot", () => {
  it("fills an empty relay context and marks every row seeded", () => {
    const store = createSessionStore();          // adapt to this file's helper
    store.getState().addContext?.("srv1", "relay");   // whatever the file uses to make a context
    store.getState().seedRelaySnapshot("srv1", {
      version: 1, takenAt: 5, machines: [machine], sessions: { m1: [] }, projects: {},
    });
    const ctx = store.getState().contexts.get("srv1")!;
    expect([...ctx.machines.keys()]).toEqual(["m1"]);
    expect(ctx.seededMachines.has("m1")).toBe(true);
    expect(ctx.snapshotTakenAt).toBe(5);
  });

  it("declines to overwrite a context that already has a live roster", () => {
    const store = createSessionStore();
    store.getState().setMachines([{ ...machine, name: "live" }], "srv1");
    store.getState().seedRelaySnapshot("srv1", {
      version: 1, takenAt: 5, machines: [{ ...machine, name: "stale" }], sessions: {}, projects: {},
    });
    const ctx = store.getState().contexts.get("srv1")!;
    expect(ctx.machines.get("m1")?.name).toBe("live");
    expect(ctx.seededMachines.size).toBe(0);
  });

  it("marks the held roster seeded when the relay goes away", () => {
    const store = createSessionStore();
    store.getState().setMachines([machine], "srv1");
    store.getState().markContextStale("srv1", 7);
    const ctx = store.getState().contexts.get("srv1")!;
    // Kept, not cleared: this is the whole of D8. An emptied sidebar is what the outage used to do.
    expect([...ctx.machines.keys()]).toEqual(["m1"]);
    expect(ctx.seededMachines.has("m1")).toBe(true);
    expect(ctx.snapshotTakenAt).toBe(7);
  });
});
```

Read `store.test.ts`'s opening lines first and use whatever helper it uses to build a store and a
relay context; do not invent `createSessionStore`/`addContext` if the file names them otherwise.

- [ ] **Step 2: Run and watch it fail**

```sh
pnpm --filter @cadre/client exec vitest run src/store/relaySnapshot.seed.test.ts
```

- [ ] **Step 3: Implement the two actions in `store.ts`**

```ts
    seedRelaySnapshot: (contextId, snapshot) => {
      get().patchContext(contextId, (ctx) => {
        if (ctx.kind !== "relay") return UNCHANGED;
        /*
          **Only into an empty context.** The seed and the dial race by design - the snapshot is read
          off disk while the relay is being called - and a live answer must win whichever order they
          land in. Testing the roster rather than a flag is what makes that true without a second
          piece of state to keep honest.
        */
        if (ctx.machines.size > 0) return UNCHANGED;
        ctx.machines = new Map(snapshot.machines.map((m) => [m.machineId, m as MachineRow]));
        ctx.seededMachines = new Set(snapshot.machines.map((m) => m.machineId));
        ctx.snapshotTakenAt = snapshot.takenAt;
        for (const [, list] of Object.entries(snapshot.sessions)) {
          for (const session of list) ctx.sessions.set(session.sessionId, session);
        }
        for (const [, list] of Object.entries(snapshot.projects)) {
          for (const project of list) ctx.projects.set(project.projectId, project);
        }
        if (snapshot.org !== undefined && ctx.org === undefined) ctx.org = snapshot.org;
      });
    },
    markContextStale: (contextId, takenAt) => {
      get().patchContext(contextId, (ctx) => {
        if (ctx.kind !== "relay" || ctx.machines.size === 0) return UNCHANGED;
        ctx.seededMachines = new Set(ctx.machines.keys());
        ctx.snapshotTakenAt = takenAt;
      });
    },
```

with the interface entries:

```ts
  /** Apply a persisted snapshot into a context that has no live roster yet. */
  seedRelaySnapshot(contextId: ContextId, snapshot: RelaySnapshot): void;
  /**
   * The relay went away: what is held is now a *report*, not live.
   *
   * The roster is deliberately **kept**. Emptying it is what an outage used to do, and an empty
   * sidebar answers none of the questions a reader has at that moment.
   */
  markContextStale(contextId: ContextId, takenAt: number): void;
```

Follow `patchContext`'s real mutation convention: read `setMachines` and copy whether it mutates
`ctx.sessions` in place or replaces the Map. If it replaces, replace here too.

- [ ] **Step 4: Wire the controller**

In `controller.ts`, near the other module-level state:

```ts
  /**
   * The persisted roster/transcript cache, and the debounce that keeps it from being written on
   * every transcript line. Built from the platform's `ConfigStore`, so browser mode gets the
   * metadata half and skips the transcripts (see `relaySnapshot.ts`).
   */
  const snapshots = createRelaySnapshotStore(configStore);
  let snapshotTimer: ReturnType<typeof setTimeout> | undefined;
```

`configStore` reaches the controller the same way the rest of the platform does — check how
`controller.ts` receives platform seams today (a `platform` argument, or an import) and follow it
rather than adding a new global.

Seeding, inside `switchContext` before the dial is started (find the call to `connectRelay*` and
put it above, `void`ed so the dial is not held behind a disk read):

```ts
    /*
      The cache is read *beside* the dial, not before it. A disk read is fast but not free, and the
      one thing that must not happen is the sidebar waiting on it: `seedRelaySnapshot` declines to
      apply into a context that already has a live roster, so the two race safely in either order.
    */
    if (server !== undefined) {
      void snapshots.load(server.serverId).then((held) => {
        if (held !== undefined) store.getState().seedRelaySnapshot(server.serverId, held);
      });
    }
```

The writer, added where the other store subscriptions are set up:

```ts
  /**
   * Record the active relay context whenever it changes, debounced.
   *
   * **Never while offline**, which is the load-bearing half: the store then holds the seed, and
   * writing it back would overwrite a good snapshot with itself while stamping a fresh `takenAt` -
   * an "as of 2 seconds ago" line over data from last Tuesday.
   */
  function scheduleSnapshotWrite(): void {
    const state = store.getState();
    const context = state.contexts.get(state.active.contextId);
    if (context?.kind !== "relay" || context.relayReachability !== "online") return;
    if (context.machines.size === 0) return;
    if (snapshotTimer !== undefined) return;
    snapshotTimer = setTimeout(() => {
      snapshotTimer = undefined;
      const now = store.getState();
      const ctx = now.contexts.get(now.active.contextId);
      if (ctx?.kind !== "relay" || ctx.relayReachability !== "online") return;
      const sessions: Record<string, SessionSummary[]> = {};
      for (const session of ctx.sessions.values()) {
        (sessions[session.machineId] ??= []).push(session);
      }
      const projects: Record<string, ProjectInfo[]> = {};
      for (const project of ctx.projects.values()) {
        (projects[project.machineId] ??= []).push(project);
      }
      void snapshots.save(ctx.contextId, {
        version: SNAPSHOT_VERSION,
        takenAt: Date.now(),
        machines: [...ctx.machines.values()],
        sessions,
        projects,
        org: ctx.org,
      });
    }, SNAPSHOT_WRITE_DEBOUNCE_MS);
  }
```

with `const SNAPSHOT_WRITE_DEBOUNCE_MS = 2_000;` at module scope, and `scheduleSnapshotWrite()`
called from the same store subscription that drives `reconcileFanout` (one subscription, two
readers). Clear `snapshotTimer` in `dispose`.

Marking stale, in `onStatusChange`'s disconnect arm, immediately before
`setConnection("disconnected", …)`:

```ts
    /*
      What is on screen is now a *report* rather than live. Kept rather than cleared: this roster and
      these sessions are the best answer available, and the reader's questions ("is my machine still
      going", "what was that conversation") are answered by stale data and not at all by none.
    */
    store.getState().markContextStale(store.getState().active.contextId, Date.now());
```

- [ ] **Step 5: Run and watch it pass**

```sh
pnpm --filter @cadre/client exec vitest run src/store/relaySnapshot.seed.test.ts src/store/controller.reconnect.test.ts
```

- [ ] **Step 6: Commit**

```sh
git add packages/client/src/store
git commit -m "feat(desktop): seed a relay context from its snapshot and keep it on a drop"
```

---

## Task 6: The loopback bypass

**Files:**
- Modify: `packages/client/src/store/controller.ts` (`connectRelayFanoutActive`'s `clientFactory`, `reconcileFanout`)
- Test: `packages/client/src/store/controller.offline.test.ts` (new)

- [ ] **Step 1: Write the failing test**

Model it on `controller.plugins-fanout.test.ts`, which already builds a fake fan-out pool — read
that file and reuse its harness. The four cases:

```ts
it("dials this machine over loopback while the relay is offline", async () => {
  // relay ctx, reachability offline, daemonBindings naming m-local for this relay,
  // seeded roster holding m-local and m-remote
  expect(pool.added).toEqual(["m-local"]);
  expect(pool.factoryFor("m-local")).toBeInstanceOf(FakeLoopbackClient);
});

it("dials nothing for a seeded remote machine", async () => {
  expect(pool.added).not.toContain("m-remote");
});

it("dials nothing when the daemon reports no binding for this relay", async () => {
  expect(pool.added).toEqual([]);
});

it("swaps the loopback client for a relay client when the relay comes back", async () => {
  // flip reachability to online and push a live roster
  expect(pool.removed).toEqual(["m-local"]);
  expect(pool.added).toEqual(["m-local", "m-local"]);
  expect(removeMachineSessionsCalls).not.toContain("m-local");
});
```

- [ ] **Step 2: Run and watch it fail**

```sh
pnpm --filter @cadre/client exec vitest run src/store/controller.offline.test.ts
```

- [ ] **Step 3: Implement the factory**

In `connectRelayFanoutActive`, add to the `new MultiMachineTransport({…})` options:

```ts
        /*
          **The one machine that can be reached without the relay**, while the relay cannot be
          reached. Read at dial time rather than captured, because the answer changes: the same
          machine id must go back to a `RelayTransportClient` the moment the relay returns, and a
          captured decision would pin it to loopback for the life of the pool.

          `undefined` for everything else, which takes the pool's own relay client (Task 1).
        */
        clientFactory: (machineId) => {
          const state = store.getState();
          if (!selectRelayOffline(state)) return undefined;
          if (machineId !== selectBoundLocalMachineId(state)) return undefined;
          return new WebSocketTransportClient(state.daemonUrl, {
            // First on the wire, for the reason `connectLocal` gives: the pool flushes buffered
            // commands inside the socket's `open` listener, so a hello sent after `connect()`
            // resolves is not first and the daemon's authorizers refuse what overtook it.
            handshake: () => ({ type: "client.hello", userId: server.userId, name: server.displayName }),
          });
        },
```

`WebSocketTransportClient` is the class `connectLocal` dials with — import it under whatever name
`@cadre/transport/client` exports (`controller.ts:54` shows the existing import list).

- [ ] **Step 4: Implement the reconciler rule**

At the top of `reconcileFanout`, after `const state = store.getState();`:

```ts
    /*
      Two rules for the offline case, and the second matters as much as the first.

      The machine the user is sitting at is dialled whatever the (seeded) roster says about it: the
      roster is a week-old report, and the daemon on this box is answering right now.

      No *other* seeded machine is dialled at all. A seeded row is relay-unreachable by definition,
      so a dial can only fail - spending a challenge/verify round trip per backoff window and
      stamping a "cached" row with a failure it did not earn.
    */
    const offline = selectRelayOffline(state);
    const bound = offline ? selectBoundLocalMachineId(state) : undefined;
```

Then in the first loop, replace the `if (!machine.online || …) continue;` guard with:

```ts
      const seeded = state.seededMachines.has(machine.machineId);
      const dialable = machine.machineId === bound || (!offline && machine.online && !seeded);
      if (!dialable || connected.has(machine.machineId) || pendingFanoutAdds.has(machine.machineId)) continue;
```

and, after the first loop, the swap:

```ts
    /*
      The relay came back, and this machine is in the pool on the wrong route.

      `removeMachine` + `addMachine` rather than a mutation, because the route lives in the client
      object: the factory is consulted once per dial. Deliberately **not** followed by
      `removeMachineSessions` - the id is identical either way, the sessions are the same sessions,
      and dropping them would blank the sidebar at the moment the outage ended.
    */
    for (const machineId of [...loopbackMembers]) {
      if (offline && machineId === bound) continue;
      loopbackMembers.delete(machineId);
      pendingFanoutAdds.delete(machineId);
      transport.removeMachine(machineId);
      // No `removeMachineSessions`: see above. The first loop re-adds this id on the next store
      // update (or on this pass, if the roster already carries it), now on the relay route.
    }
```

`loopbackMembers` is a module-scope `const loopbackMembers = new Set<string>();` in the controller,
written by the factory (`loopbackMembers.add(machineId)` on the line before it returns the loopback
client) and cleared in `disposeFanoutReconciler` alongside `pendingFanoutAdds` — the set belongs to
the pool being let go, exactly as the dial-failure map does.

The loop is placed **after** the first loop and **before** the existing "connected but not online"
loop, so a swap and a departure cannot both act on the same id in one pass.

- [ ] **Step 5: Run and watch it pass**

```sh
pnpm --filter @cadre/client exec vitest run src/store/
```

- [ ] **Step 6: Commit**

```sh
git add packages/client/src/store/controller.ts packages/client/src/store/controller.offline.test.ts
git commit -m "feat(desktop): reach this machine over loopback while the relay is down"
```

---

## Task 7: Bindings reach the store

**Files:**
- Modify: `packages/client/src/components/AppShell.tsx`
- Test: covered by Task 6's controller cases plus the e2e in Task 11 (no separate unit test: this is
  three lines of effect with no branch of its own).

- [ ] **Step 1: Add the effect**

Beside the registry effect in `AppShell.tsx`:

```tsx
  /*
    The daemon's own `(relayUrl, machineId)` bindings, mirrored into the store.

    The probe is a hook and the fan-out reconciler is not a component, so the value has to cross
    into store state for the offline bypass to read it (`selectBoundLocalMachineId`). Value-compared
    inside `setDaemonBindings`, because the probe repolls every 10s and the reconciler runs on every
    store update.
  */
  const daemonBindings = useLocalDaemonControls().status?.info?.bindings;
  const setDaemonBindings = useSessionState((s) => s.setDaemonBindings);
  useEffect(() => {
    setDaemonBindings(daemonBindings);
  }, [daemonBindings, setDaemonBindings]);
```

`useLocalDaemonControls` may already be called in this component — reuse the existing call rather
than adding a second.

- [ ] **Step 2: Forward reachability from the registry effect**

Add to the `createRelayRegistry({…})` options at `AppShell.tsx:494`:

```tsx
      onReachability: (state) => setRelayReachability(state, server.serverId),
```

with `const setRelayReachability = useSessionState((s) => s.setRelayReachability);` above and
`setRelayReachability` added to the effect's dependency array.

- [ ] **Step 3: Typecheck and run the client suite**

```sh
pnpm --filter @cadre/client exec tsc -b --force && pnpm --filter @cadre/client test
```

- [ ] **Step 4: Commit**

```sh
git add packages/client/src/components/AppShell.tsx
git commit -m "feat(desktop): mirror daemon bindings and relay reachability into the store"
```

---

## Task 8: The bar, and one gate

**Files:**
- Create: `packages/client/src/components/relayOffline.ts`, `packages/client/src/components/RelayOfflineBar.tsx`
- Modify: `packages/client/src/components/AppShell.tsx` (mount), `packages/client/src/i18n/catalogs/en/connection.ts`, `packages/client/src/i18n/catalogs/zh-CN/connection.ts`
- Test: `packages/client/src/components/RelayOfflineBar.test.tsx`

- [ ] **Step 1: Write the failing test**

```tsx
import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { RelayOfflineBar } from "./RelayOfflineBar.js";
// Follow the harness the neighbouring component tests use to provide a store + i18n.

describe("RelayOfflineBar", () => {
  it("renders nothing in a local context", () => {
    renderWithStore(<RelayOfflineBar />, localContextState());
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("renders nothing while reachability is unknown", () => {
    renderWithStore(<RelayOfflineBar />, relayState({ relayReachability: "unknown" }));
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("names the relay and when the data is from", () => {
    renderWithStore(<RelayOfflineBar />, relayState({
      relayReachability: "offline", relayUrl: "https://relay.test", snapshotTakenAt: Date.now() - 60_000,
    }));
    const bar = screen.getByRole("status");
    expect(bar.textContent).toContain("relay.test");
    expect(bar.textContent).toContain("Relay network disconnected");
  });

  it("says so when there is no snapshot at all", () => {
    renderWithStore(<RelayOfflineBar />, relayState({ relayReachability: "offline", snapshotTakenAt: undefined }));
    expect(screen.getByRole("status").textContent).toContain("No cached");
  });
});
```

- [ ] **Step 2: Run and watch it fail**

```sh
pnpm --filter @cadre/client exec vitest run src/components/RelayOfflineBar.test.tsx
```

- [ ] **Step 3: Implement `relayOffline.ts`**

```ts
/**
 * **The one thing a relay-only control asks before offering itself.**
 *
 * A hook plus a message key rather than a condition each surface re-derives, because there are a
 * dozen such surfaces and they must not drift: sharing, invites, members, archives, fork-resume,
 * rename, enrolment, recovery. A new one has one thing to read.
 *
 * The controls are **disabled, not hidden** — the opposite of what the local-mode spec's D5 chose
 * for a context with no account, and for the reason that made D5 right there: here they will work
 * again in a moment, and a screen that re-lays itself on every relay blip is worse than one whose
 * greyed controls say why.
 */
import { useSessionState } from "../react/context.js";
import { selectRelayOffline } from "../store/context.js";
import type { MessageKey } from "../i18n/index.js";

export const RELAY_OFFLINE_TOOLTIP = "connection.relayOffline.controlTooltip" satisfies MessageKey;

export function useRelayOffline(): boolean {
  return useSessionState(selectRelayOffline);
}
```

- [ ] **Step 4: Implement `RelayOfflineBar.tsx`**

```tsx
import { WifiOff } from "lucide-react";
import { useSessionState } from "../react/context.js";
import { useT } from "../i18n/index.js";
import { selectRelayOffline } from "../store/context.js";
import { useRelayReconnect } from "./useRelayReconnect.js";   // or the controller action for a redial
import { relativeTime } from "../lib/time.js";                // use whatever this repo already has

/**
 * **The one place a relay outage is stated.**
 *
 * A persistent bar rather than a workbench problem entry: a problem is dismissible and describes
 * something that failed once, while this is a *state* the whole window is in, and it must not be
 * possible to dismiss the explanation for why half the controls are grey. It replaces the
 * "machine list could not be loaded" notice, which said a smaller version of the same thing.
 *
 * Local contexts never render it — there is no relay to be disconnected from, and that is exactly
 * the rule that keeps a relay failure off the machine the user is sitting at.
 */
export function RelayOfflineBar() {
  const t = useT();
  const offline = useSessionState(selectRelayOffline);
  const relayUrl = useSessionState((s) => s.contexts.get(s.active.contextId)?.relayUrl);
  const takenAt = useSessionState((s) => s.contexts.get(s.active.contextId)?.snapshotTakenAt);
  const retry = useRelayReconnect();
  if (!offline) return null;
  const host = relayUrl === undefined ? "" : new URL(relayUrl).host;
  return (
    <div role="status" className="flex flex-wrap items-center gap-3 border-b border-border bg-card px-4 py-2 text-sm">
      <WifiOff className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
      <span className="min-w-0 flex-1 break-words">
        <span className="font-medium">{t("connection.relayOffline.title")}</span>
        {host ? ` — ${host}` : ""}
        {" · "}
        {takenAt === undefined
          ? t("connection.relayOffline.noSnapshot")
          : t("connection.relayOffline.asOf", { when: relativeTime(takenAt) })}
      </span>
      <button type="button" className="rounded px-2 py-1 text-primary focus-visible:outline" onClick={retry}>
        {t("connection.relayOffline.retry")}
      </button>
    </div>
  );
}
```

If no relative-time helper exists, render an absolute local time with
`new Date(takenAt).toLocaleString()` rather than adding a formatting library. `useRelayReconnect`
is a two-line hook calling the controller's existing reconnect entry point plus
`machineRosterIsStale()`; if the controller exposes a redial already, call that directly.

- [ ] **Step 5: Add the strings to both catalogs**

`i18n/catalogs/en/connection.ts`, a new group:

```ts
  /**
   * The relay-outage bar and the tooltip every control it disables shares. One group, because the
   * bar is the explanation for the tooltips and the two must say the same thing.
   */
  relayOffline: {
    title: "Relay network disconnected",
    asOf: "Showing machines and sessions as of {{when}}",
    noSnapshot: "No cached machines or sessions for this workspace",
    retry: "Retry",
    controlTooltip: "Unavailable while the relay network is disconnected",
    cachedMark: "cached",
    cachedMarkTitle: "From the last time the relay answered, {{when}}",
  },
```

Mirror it into `i18n/catalogs/zh-CN/connection.ts` with the same keys (the `Catalog` type makes an
omission a compile error, which is the point):

```ts
  relayOffline: {
    title: "中继网络已断开",
    asOf: "显示的是 {{when}} 的机器与会话",
    noSnapshot: "此工作区没有缓存的机器或会话",
    retry: "重试",
    controlTooltip: "中继网络断开时此功能不可用",
    cachedMark: "缓存",
    cachedMarkTitle: "来自中继最后一次响应时（{{when}}）",
  },
```

- [ ] **Step 6: Mount it**

In `AppShell.tsx`'s return, beside `<GearZeroSyncNotice />`:

```tsx
      <RelayOfflineBar />
```

- [ ] **Step 7: Run and watch it pass, then typecheck**

```sh
pnpm --filter @cadre/client exec vitest run src/components/RelayOfflineBar.test.tsx src/i18n
pnpm --filter @cadre/client exec tsc -b --force
```

- [ ] **Step 8: Commit**

```sh
git add packages/client/src/components/RelayOfflineBar.tsx packages/client/src/components/relayOffline.ts packages/client/src/components/RelayOfflineBar.test.tsx packages/client/src/components/AppShell.tsx packages/client/src/i18n
git commit -m "feat(desktop): say when the relay network is disconnected"
```

---

## Task 9: Cached rows read as cached

**Files:**
- Modify: `packages/client/src/components/use-chat-list.ts` and `session-list.ts` (carry `seeded` onto `HostGroup`), `MachineRowMarks.tsx`
- Test: `packages/client/src/components/session-list.test.ts`

- [ ] **Step 1: Write the failing test**

Append to `session-list.test.ts`:

```ts
it("marks a seeded machine as cached and not known", () => {
  const model = buildChatListModel({
    ...baseArgs(),
    machines: new Map([["m1", { machineId: "m1", name: "workstation", online: true } as never]]),
    seededMachines: new Set(["m1"]),
  });
  const host = model.hosts.find((h) => h.machineId === "m1")!;
  // `known: false` is what already refuses the `+` and files the row under OFFLINE. `seeded` is
  // why, and it is what the row's mark reads - "we were never told" and "the relay is down" are
  // different sentences.
  expect(host.known).toBe(false);
  expect(host.seeded).toBe(true);
});
```

- [ ] **Step 2: Run and watch it fail**

```sh
pnpm --filter @cadre/client exec vitest run src/components/session-list.test.ts -t "cached"
```

- [ ] **Step 3: Implement**

On `HostGroup` (`session-list.ts:116`), after `known`:

```ts
  /**
   * This row came from a **persisted snapshot**, not from the relay.
   *
   * Beside `known` rather than folded into it, because they are different sentences a reader needs
   * told differently: `known: false` is "the roster does not name this machine", and this is "the
   * relay is unreachable, so what you see is from the last time it answered". Both file the row
   * under OFFLINE; only this one has a date to give.
   */
  seeded: boolean;
```

Set `seeded: seededMachines.has(machineId)` in every place `HostGroup` is constructed, and
`known: known && !seeded` where `known` is computed for roster rows. Add `seededMachines` to
`buildChatListModel`'s argument type and pass it from `use-chat-list.ts`
(`useSessionState((s) => s.seededMachines)`).

Then in `MachineRowMarks.tsx`, render the mark when `seeded`:

```tsx
      {seeded ? (
        <span className={ROW_BADGE_CLASS + " bg-accent text-muted-foreground"} title={t("connection.relayOffline.cachedMarkTitle", { when })}>
          {t("connection.relayOffline.cachedMark")}
        </span>
      ) : null}
```

reusing `ROW_BADGE_CLASS` from `ThisMachineBadge.tsx` so the row height does not change.

- [ ] **Step 4: Run and watch it pass**

```sh
pnpm --filter @cadre/client exec vitest run src/components/
```

- [ ] **Step 5: Commit**

```sh
git add packages/client/src/components
git commit -m "feat(desktop): mark a cached machine row as cached"
```

---

## Task 10: Read-only cached conversations, and the disabled controls

**Files:**
- Modify: `packages/client/src/components/SessionPanel.tsx`
- Modify: the relay-only surfaces listed below
- Test: `packages/client/src/components/SessionPanel.offline.test.tsx` (new)

- [ ] **Step 1: Write the failing test**

```tsx
it("refuses the composer and says why for a cached remote session", () => {
  renderPanelWithStore({ relayReachability: "offline", seededMachines: new Set(["m-remote"]), session: { machineId: "m-remote", state: "alive" } });
  expect(screen.getByText(/relay network is disconnected/i)).toBeInTheDocument();
  expect(screen.getByRole("textbox")).toHaveProperty("disabled", true);
});

it("leaves the composer alone for a session on the machine we can still reach", () => {
  renderPanelWithStore({
    relayReachability: "offline",
    daemonBindings: [{ relayUrl: "https://relay.test", machineId: "m-local" }],
    session: { machineId: "m-local", state: "alive" },
  });
  expect(screen.queryByText(/relay network is disconnected/i)).toBeNull();
  expect(screen.getByRole("textbox")).toHaveProperty("disabled", false);
});
```

Read the `disabled` DOM property, not `toBeDisabled` — the client suite has no jest-dom, and
`toBeDisabled` fails as "Invalid Chai property", which means the assertion never runs.

- [ ] **Step 2: Run and watch it fail**

```sh
pnpm --filter @cadre/client exec vitest run src/components/SessionPanel.offline.test.tsx
```

- [ ] **Step 3: Implement the rung**

`composerReason` gains one argument and one branch, placed above `occupied` (the relay being down
is the more complete explanation, and an `occupied` note would send the reader to take over a
session they cannot reach):

```ts
function composerReason(args: {
  state: SessionState | undefined;
  adoptionRefused: boolean;
  isObserver: boolean;
  vendorName: string;
  /**
   * The relay is unreachable **and this session is not on the machine we can still reach**.
   *
   * Above `occupied` and below the role, because it is a fact about the network rather than about
   * this reader: an observer is an observer whether or not the relay is up, and telling them to
   * take over a session no command can reach would be advice that cannot work.
   */
  relayOffline: boolean;
}): string | undefined {
  if (args.adoptionRefused) { … }
  if (args.isObserver) { … }
  if (args.relayOffline) return translate("session.sessionPanel.composerRelayOffline");
  if (args.state === "occupied") { … }
  …
}
```

with the caller computing it:

```ts
  const relayOffline = useRelayOffline();
  const boundLocal = useSessionState(selectBoundLocalMachineId);
  /*
    Case-insensitively, exactly as `typedHere` compares the same two values: machine ids are folded
    when they become `cadre://` authorities, and a case difference deciding a session is unreachable
    would read as the relay being down for one row and up for its neighbour.
  */
  const reachableLocally =
    boundLocal !== undefined && session?.machineId.toLowerCase() === boundLocal.toLowerCase();
  const composerBlock = composerReason({
    state: session?.state,
    adoptionRefused,
    isObserver,
    vendorName,
    relayOffline: relayOffline && !reachableLocally,
  });
```

Add the string to both catalogs under `session.sessionPanel.composerRelayOffline`:
EN "The relay network is disconnected, so this conversation is read-only. Showing it as it was when
the relay last answered."; zh-CN "中继网络已断开，此会话为只读。显示的是中继最后一次响应时的内容。"

Also suppress the take-over overlay and the model picker when `relayOffline && !reachableLocally` —
both already read `writable`, so confirm by reading their conditions and only change what does not.

- [ ] **Step 4: Disable the relay-only surfaces**

The shape, once — `MachineSharingToggle.tsx` is representative and the rest follow it exactly:

```tsx
  const relayOffline = useRelayOffline();
  …
  <Switch
    checked={shared}
    // Folded into whatever condition is already there, never replacing it: a control the relay
    // would refuse anyway must stay refused when the relay comes back.
    disabled={existingDisabled || relayOffline}
    title={relayOffline ? t(RELAY_OFFLINE_TOOLTIP) : existingTitle}
  />
```

Apply that to each of:

- `components/MachineSharingToggle.tsx`
- `components/machine/PermissionsSection.tsx`
- `components/workspacePages/MembersPage.tsx` (its action buttons)
- `components/workspace/InviteSection.tsx`
- `components/ForkSessionDialog.tsx` (the trigger)
- `components/MachineRowMenu.tsx` (rename / manage items)
- `components/settings/RecoveryConfigPanel.tsx` (its write buttons)
- the enrol-this-machine affordance (`daemon/useEnrolThisMachine.ts`'s consumer)

And hide `components/PresenceAvatars.tsx` when `relayOffline` — there is nobody to show, and a
frozen list of colleagues is a live-looking claim from data that cannot refresh (the same reasoning
`forgetPresence` records).

- [ ] **Step 5: Run the whole client suite and typecheck**

```sh
pnpm --filter @cadre/client exec tsc -b --force && pnpm --filter @cadre/client test
```

- [ ] **Step 6: Commit**

```sh
git add packages/client/src
git commit -m "feat(desktop): render a cached conversation read-only and disable relay controls"
```

---

## Task 10b: Cached transcripts are written and read

Task 4 built the store and Task 10 renders from it; this is the wiring between them, which nothing
else covers.

**Files:**
- Modify: `packages/client/src/store/controller.ts` (write on quiet, load on open)
- Test: `packages/client/src/store/controller.offline.test.ts` (extend Task 6's file)

- [ ] **Step 1: Write the failing test**

```ts
it("writes a session's transcript to the cache once the stream goes quiet", async () => {
  // relay ctx online, a session attached, two events applied
  vi.advanceTimersByTime(TRANSCRIPT_WRITE_DEBOUNCE_MS);
  await Promise.resolve();
  expect(await snapshots.loadTranscript("srv1", "m1", "s1")).toMatchObject({ events: [{ seq: 1 }, { seq: 2 }] });
});

it("writes no transcript while the relay is offline", async () => {
  // the store then holds the cache's own contents; writing back would restamp `takenAt`
  vi.advanceTimersByTime(TRANSCRIPT_WRITE_DEBOUNCE_MS);
  await Promise.resolve();
  expect(await snapshots.loadTranscript("srv1", "m1", "s1")).toBeUndefined();
});

it("loads a cached transcript when a seeded session is opened offline", async () => {
  await snapshots.saveTranscript("srv1", "m-remote", "s-remote", { takenAt: 1, events: [{ seq: 9 } as never] });
  controller.attach("s-remote");
  await Promise.resolve();
  expect(store.getState().transcripts.get("s-remote")).toEqual([{ seq: 9 }]);
});
```

Use the controller's real attach entry point rather than `controller.attach` if it is named
otherwise; `controller.commands.test.ts` shows the shape.

- [ ] **Step 2: Run and watch it fail**

```sh
pnpm --filter @cadre/client exec vitest run src/store/controller.offline.test.ts -t transcript
```

- [ ] **Step 3: Implement the writer**

At module scope: `const TRANSCRIPT_WRITE_DEBOUNCE_MS = 3_000;` and
`const transcriptTimers = new Map<string, ReturnType<typeof setTimeout>>();`.

In the place where a session event is applied to the store (`flushSessionEvents`, or `applyEvent`'s
caller — whichever is the single funnel), after the store write:

```ts
  /**
   * Keep a copy of what this conversation looked like, so an outage can still show it.
   *
   * Debounced per session and re-armed on every event, so a busy agent writes once when it pauses
   * rather than once per line. Skipped while the relay is unreachable, because the store then holds
   * the *cache's own* contents: writing them back would stamp a fresh `takenAt` on data from the
   * last time the relay answered, and the bar would claim it was seconds old.
   */
  function scheduleTranscriptWrite(sessionId: string): void {
    const state = store.getState();
    const context = state.contexts.get(state.active.contextId);
    if (context?.kind !== "relay" || context.relayReachability !== "online") return;
    const session = context.sessions.get(sessionId);
    if (session === undefined) return;
    clearTimeout(transcriptTimers.get(sessionId));
    transcriptTimers.set(sessionId, setTimeout(() => {
      transcriptTimers.delete(sessionId);
      const now = store.getState();
      const ctx = now.contexts.get(now.active.contextId);
      if (ctx?.kind !== "relay" || ctx.relayReachability !== "online") return;
      const events = ctx.transcripts.get(sessionId);
      if (events === undefined || events.length === 0) return;
      void snapshots.saveTranscript(ctx.contextId, session.machineId, sessionId, {
        takenAt: Date.now(),
        events,
      });
    }, TRANSCRIPT_WRITE_DEBOUNCE_MS));
  }
```

Clear every timer in `dispose`.

- [ ] **Step 4: Implement the read**

Where a session is attached (the controller's attach path, beside `awaitSessionList`'s equivalent
for a session):

```ts
    /*
      A seeded session has no live transport to attach to, so the cache is the only thing that can
      fill the pane. Read only when the pane would otherwise be empty: a session this window has
      already been watching holds the real thing, and overwriting it with an older copy would make
      re-opening a tab lose the end of the conversation.
    */
    if (selectRelayOffline(store.getState()) && (store.getState().transcripts.get(sessionId)?.length ?? 0) === 0) {
      const context = store.getState().contexts.get(store.getState().active.contextId);
      const machineId = context?.sessions.get(sessionId)?.machineId;
      if (context !== undefined && machineId !== undefined) {
        void snapshots.loadTranscript(context.contextId, machineId, sessionId).then((held) => {
          if (held === undefined || held.events.length === 0) return;
          // Re-checked after the await: a live attach may have landed while the disk was read, and
          // the cache must never overwrite a real answer.
          if ((store.getState().transcripts.get(sessionId)?.length ?? 0) > 0) return;
          store.getState().seedTranscript(context.contextId, sessionId, held.events);
        });
      }
    }
```

`seedTranscript(contextId, sessionId, events)` is a new store action, a `patchContext` that sets
`ctx.transcripts` for that id and nothing else.

Also prune after each snapshot write, so the transcript family stays bounded — in
`scheduleSnapshotWrite`'s timer body, after `snapshots.save(...)`:

```ts
      // Bound the family to the sessions the roster still names, newest first. An unpruned document
      // costs only disk, so this is deliberately after the save and not awaited by it.
      const keep = [...ctx.sessions.values()]
        .slice(0, SNAPSHOT_MAX_SESSIONS)
        .map((s) => [s.machineId, s.sessionId] as const);
      void snapshots.prune(ctx.contextId, keep);
```

- [ ] **Step 5: Run and watch it pass**

```sh
pnpm --filter @cadre/client exec vitest run src/store/
```

- [ ] **Step 6: Commit**

```sh
git add packages/client/src/store
git commit -m "feat(desktop): cache a relay conversation and read it back offline"
```

---

## Task 11: Scenarios and e2e

**Files:**
- Modify: `packages/client/src/scenarios/registry.tsx`
- Create: `packages/client/e2e/relay-offline.spec.ts` (follow the directory the other specs live in)

- [ ] **Step 1: Add the scenario**

One scenario, `relay-offline`, seeding: a relay context with `relayReachability: "offline"`, a
`seededMachines` set holding a remote machine and not the local one, `daemonBindings` naming the
local machine for that relay, two sessions (one per machine), and a `snapshotTakenAt` of an hour
ago. Follow `scenarios/seed.ts`'s existing helpers; **date any fixture relative to now**, since the
sidebar has a 7-day horizon and hard-coded dates rot.

- [ ] **Step 2: Write the spec**

```ts
import { expect, test } from "@playwright/test";
import { openScenario } from "./support/scenario.js";   // follow the existing helper

// Serial: both cases read the same persisted snapshot document.
test.describe.serial("relay offline", () => {
  test("says the relay is disconnected and shows cached rows", async ({ page }) => {
    await openScenario(page, "relay-offline");
    await expect(page.getByRole("status").filter({ hasText: "Relay network disconnected" })).toBeVisible();
    await expect(page.getByText("cached").first()).toBeVisible();
  });

  test("the local machine can still start a chat and the remote one cannot", async ({ page }) => {
    await openScenario(page, "relay-offline");
    const local = page.getByRole("button", { name: /new chat on workstation-local/i });
    await expect(local).not.toHaveAttribute("aria-disabled", "true");
    const remote = page.getByRole("button", { name: /new chat on workstation-remote/i });
    await expect(remote).toHaveAttribute("aria-disabled", "true");
  });

  test("a cached remote conversation is read-only", async ({ page }) => {
    await openScenario(page, "relay-offline");
    await page.getByRole("button", { name: /remote conversation/i }).click();
    await expect(page.getByText(/relay network is disconnected/i)).toBeVisible();
  });
});
```

Match the accessible names to what the components actually render — read them out of the DOM with a
screenshot run rather than guessing.

- [ ] **Step 3: Run it**

```sh
# Kill any stray vite on :3100 first — a main-repo server silently tests the wrong checkout.
pnpm --filter @cadre/client test:e2e -- relay-offline
```

- [ ] **Step 4: Look at it**

```sh
pnpm --filter @cadre/client screenshots
```

Read the PNGs in `packages/client/screenshots/` for the `relay-offline` scenario. Do not claim it
renders without having looked.

- [ ] **Step 5: Commit**

```sh
git add packages/client/src/scenarios packages/client/e2e
git commit -m "test(desktop): cover the relay-offline surface end to end"
```

---

## Task 12: Full verification, review, PR

- [ ] **Step 1: Run every local suite**

```sh
cd crates && CADRE_LIVE_RELAY=skip cargo test --workspace --locked --no-fail-fast; cd ..
pnpm test
pnpm --filter @cadre/client test:e2e
```

Rust should be unaffected (no `crates/` change), so it is a regression check, not a target. Read the
Windows baseline-red list before blaming a failure on this branch.

- [ ] **Step 2: Own review pass**

Re-read the whole diff against the spec: every §4 subsection should map to a task, and every new
behaviour should have a test that was watched failing.

- [ ] **Step 3: Independent review**

Pipe the diff to Codex per CLAUDE.md (`codex exec -c model="gpt-5.6-sol" --sandbox read-only -`),
asking specifically for: races between the seed and the dial, the loopback/relay swap leaking two
clients for one machine, cache writes that could overwrite good data with stale, and any relay-only
surface left enabled. Triage every finding against the source; say which were rejected and why.

- [ ] **Step 4: Open the PR and merge when conflict-free**

```sh
HOME=/c/Users/<you> git push -u origin HEAD
gh pr create --fill
gh pr view --json mergeable
gh pr merge --squash
```

Do not wait for CI (repo policy), but watch the run afterwards and fix forward if `main` goes red.
