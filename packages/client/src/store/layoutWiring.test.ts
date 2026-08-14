// @vitest-environment node
// Node, not jsdom: the lineage test seals a real blob, and @cadre/crypto's tweetnacl rejects
// jsdom-realm Uint8Arrays (the same reason crypto/** tests are node-matched in vite.config.ts).
import { beforeEach, describe, expect, it, vi } from "vitest";
import { generateSigningKeyPair } from "@cadre/crypto";
import type { OrgTree, SessionSummary } from "@cadre/protocol";
import { createSessionStore } from "./store.js";
import type { PersistedRelayAccount } from "./context.js";
import { wireContextLayout, type LayoutWiringEffects } from "./layoutWiring.js";
import { createLayoutRoaming, type LayoutRoaming, type LayoutRoamingConfig } from "./layoutRoaming.js";
import { openLayout } from "../crypto/layoutSeal.js";
import type { LayoutBucket } from "./layoutBuckets.js";
import type { RestoreGuards } from "../workbench/panes.js";
import { LAYOUT_SNAPSHOT_VERSION, type LayoutSnapshot } from "../workbench/layoutSnapshot.js";

const RELAY_URL = "wss://relay.test";

const snap = (marker: string): LayoutSnapshot => ({
  v: LAYOUT_SNAPSHOT_VERSION,
  savedAt: "2026-08-13T00:00:00.000Z",
  viewport: { w: 800, h: 600 },
  geometry: { orientation: "horizontal", nodes: [{ fraction: 1 }] },
  maximizedGroup: null,
  groups: [{ tabs: [{ kind: "file", machineId: "m", path: `/${marker}.ts`, pinned: false }], active: 0 }],
  activeGroup: 0,
  latent: [],
});

const summary: SessionSummary = {
  sessionId: "s-1",
  machineId: "m-1",
  vendor: "claude",
  cwd: "/x",
  name: "x",
  status: "running",
  startedAt: "2026-06-08T10:00:00Z",
  lastSeq: -1,
  class: "app-managed",
};

const tree: OrgTree = {
  workspaces: [{
    workspaceId: "w-1",
    name: "Core",
    role: "owner",
    createdAt: "2026-06-25T00:00:00.000Z",
    projects: [
      { projectId: "p1", workspaceId: "w-1", name: "One", createdAt: "", checkouts: [] },
      { projectId: "p2", workspaceId: "w-1", name: "Two", createdAt: "", checkouts: [] },
    ],
  }],
};

/** In-memory effects: the real switcher and binding logic run, nothing touches a workbench. */
function fakeEffects(overrides: Partial<LayoutWiringEffects> = {}) {
  const buckets = new Map<string, LayoutBucket>(); // `${contextId}|${key}`
  const effects: LayoutWiringEffects = {
    capture: vi.fn(async () => snap("live")),
    restore: vi.fn(async () => ({ latent: [], degradedFlat: false })),
    closeAll: vi.fn(async () => true),
    hasDirty: vi.fn(async () => false),
    saveAll: vi.fn(async () => true),
    loadBucket: (contextId, key) => buckets.get(`${contextId}|${key}`),
    saveBucket: vi.fn((contextId, key, bucket) => { buckets.set(`${contextId}|${key}`, bucket); }),
    ...overrides,
  };
  return { effects, buckets };
}

function seedRelay(
  store: ReturnType<typeof createSessionStore>,
  opts: { usk?: string; workspaceId?: string; org?: OrgTree } = {},
): PersistedRelayAccount {
  const account: PersistedRelayAccount = {
    relayUrl: RELAY_URL,
    userId: "u-1",
    publicKey: "pk",
    secretKey: "sk",
    displayName: "Me",
    ...(opts.usk === undefined ? {} : { usk: opts.usk }),
  };
  store.getState().addRelayAccount(account);
  store.getState().ensureContextForAccount(account);
  store.getState().setActiveScope(
    opts.workspaceId === undefined
      ? { contextId: RELAY_URL }
      : { contextId: RELAY_URL, workspaceId: opts.workspaceId },
  );
  if (opts.org) store.getState().setOrgTree(opts.org, RELAY_URL);
  return account;
}

// The store persists `activeProjectKey` and the accounts; one test's state must not seed the
// next. Guarded: this file runs under node, where the store simply skips persistence.
beforeEach(() => { if (typeof localStorage !== "undefined") localStorage.clear(); });

describe("wireContextLayout", () => {
  it("installs itself as the store's projectSwitcher; switchProject routes through the switcher", async () => {
    const store = createSessionStore();
    store.getState().setActiveProjectKey("A");
    const { effects, buckets } = fakeEffects();
    wireContextLayout(store, "local", { effects });

    expect(store.getState().projectSwitcher).toBeDefined();
    store.getState().switchProject("B");
    await vi.waitFor(() => expect(store.getState().activeProjectKey).toBe("B"));
    // The outgoing layout was captured under the ledger's key, in this context's bucket.
    expect(buckets.get("local|A")?.snapshot.groups[0]?.tabs[0]).toMatchObject({ path: "/live.ts" });
  });

  it("seeds the ledger from activeProjectKey at construction: switching to it is a no-op", async () => {
    const store = createSessionStore();
    store.getState().setActiveProjectKey("A");
    const { effects } = fakeEffects();
    const wiring = wireContextLayout(store, "local", { effects });

    await wiring.switchTo("A");
    expect(effects.capture).not.toHaveBeenCalled();
    expect(store.getState().activeProjectKey).toBe("A");
  });

  it("restore guards answer from the store: session roster, machine online + dial verdict", async () => {
    const store = createSessionStore();
    store.getState().setActiveProjectKey("A");
    store.getState().applyEvent({ type: "session.list.result", sessions: [summary] });
    store.getState().setMachines([
      { machineId: "m-1", name: "up", online: true, lastSeenAt: "", capabilities: [] },
      { machineId: "m-off", name: "down", online: false, lastSeenAt: "", capabilities: [] },
      { machineId: "m-dial", name: "listed-but-unreachable", online: true, lastSeenAt: "", capabilities: [] },
    ]);
    store.getState().setMachineDialFailure("m-dial", { machineId: "m-dial", attempts: 3, reason: "refused", retryAfter: Date.now() + 60_000 });

    let guards: RestoreGuards | undefined;
    const { effects, buckets } = fakeEffects({
      restore: vi.fn(async (_snapshot: LayoutSnapshot, g: RestoreGuards) => {
        guards = g;
        return { latent: [], degradedFlat: false };
      }),
    });
    buckets.set("local|B", { snapshot: snap("b"), baseUpdatedAt: null });
    const wiring = wireContextLayout(store, "local", { effects });

    await wiring.switchTo("B");
    expect(guards).toBeDefined();
    expect(guards!.canShowSession("s-1")).toBe(true);
    expect(guards!.canShowSession("nope")).toBe(false);
    expect(guards!.canShowFile("m-1")).toBe(true);
    expect(guards!.canShowFile("m-off")).toBe(false);
    expect(guards!.canShowFile("m-dial")).toBe(false);
    expect(guards!.canShowFile("unknown")).toBe(false);
  });

  it("a lossy restore lands in layoutNotice, dismissable like every other notice", async () => {
    const store = createSessionStore();
    store.getState().setActiveProjectKey("A");
    const { effects, buckets } = fakeEffects({
      restore: vi.fn(async (snapshot: LayoutSnapshot) => ({ latent: [snapshot.groups[0]!.tabs[0]!], degradedFlat: false })),
    });
    buckets.set("local|B", { snapshot: snap("b"), baseUpdatedAt: null });
    const wiring = wireContextLayout(store, "local", { effects });

    await wiring.switchTo("B");
    expect(store.getState().layoutNotice).toMatch(/1 tab/);
    store.getState().setLayoutNotice(undefined);
    expect(store.getState().layoutNotice).toBeUndefined();
  });

  it("no usk: refreshRoaming never creates a roaming client (spec §5, local-only)", () => {
    const store = createSessionStore();
    seedRelay(store, { workspaceId: "w-1", org: tree }); // account without usk
    const createRoaming = vi.fn();
    const { effects } = fakeEffects();
    const wiring = wireContextLayout(store, RELAY_URL, { effects, createRoaming: createRoaming as unknown as typeof createLayoutRoaming });

    wiring.refreshRoaming();
    expect(createRoaming).not.toHaveBeenCalled();
  });

  it("usk: refreshRoaming builds roaming for the active workspace, prefetches org keys, reuses the org auth", async () => {
    const store = createSessionStore();
    const account = seedRelay(store, { usk: "USK", workspaceId: "w-1", org: tree });
    const prefetch = vi.fn(async () => {});
    let config: LayoutRoamingConfig | undefined;
    const createRoaming = vi.fn((c: LayoutRoamingConfig): LayoutRoaming => {
      config = c;
      return { prefetch, resolveRemote: () => undefined, awaitFirstFetch: async () => {}, push: () => {} };
    });
    const authenticate = vi.fn(async () => "tok");
    const { effects } = fakeEffects();
    const wiring = wireContextLayout(store, RELAY_URL, { effects, createRoaming, authenticate });

    wiring.refreshRoaming();
    expect(createRoaming).toHaveBeenCalledOnce();
    expect(config).toMatchObject({ relayUrl: RELAY_URL, workspaceId: "w-1", usk: "USK" });
    expect(prefetch).toHaveBeenCalledWith(["org:p1", "org:p2"]);
    // The token path is the same relay auth machinery the org fetches use, minted per request.
    await expect(config!.getToken()).resolves.toBe("tok");
    expect(authenticate).toHaveBeenCalledWith(account, expect.anything());

    // Re-arm: a second refresh reuses the instance for the same workspace but prefetches again -
    // a failed first fetch must not leave the upload gate closed for the life of the context.
    wiring.refreshRoaming();
    expect(createRoaming).toHaveBeenCalledOnce();
    expect(prefetch).toHaveBeenCalledTimes(2);

    // Addressed to this wiring's context: once another context is active, refresh is a no-op.
    store.getState().setActiveScope({ contextId: "local" });
    wiring.refreshRoaming();
    expect(prefetch).toHaveBeenCalledTimes(2);
  });

  it("an unpinned relay scope resolves the workspace from the org tree when it arrives", () => {
    const store = createSessionStore();
    seedRelay(store, { usk: "USK" }); // no workspaceId, no tree yet
    const createRoaming = vi.fn((_config: LayoutRoamingConfig): LayoutRoaming => ({
      prefetch: async () => {}, resolveRemote: () => undefined, awaitFirstFetch: async () => {}, push: () => {},
    }));
    const { effects } = fakeEffects();
    const wiring = wireContextLayout(store, RELAY_URL, { effects, createRoaming });

    wiring.refreshRoaming(); // nothing knowable yet
    expect(createRoaming).not.toHaveBeenCalled();

    store.getState().setOrgTree(tree, RELAY_URL);
    wiring.refreshRoaming();
    expect(createRoaming).toHaveBeenCalledOnce();
    expect(createRoaming.mock.calls[0]![0]).toMatchObject({ workspaceId: "w-1" });
  });

  /**
   * The lineage invariant, pinned: a bucket's `baseUpdatedAt` never exceeds the roaming cache's
   * `updatedAt` for its key. Exercised the way the header comment says it is held - prefetch
   * before resolve, push-ack refreshing the cache - over a real roaming client and real switcher:
   * switch away (capture + push, ack T1 lands in the cache), switch back (resolve copies T1 into
   * the bucket as its new base). At no point does the bucket claim a stamp the cache has not seen.
   */
  it("switch -> push-ack -> switch-back keeps bucket lineage behind the roaming cache", async () => {
    const usk = generateSigningKeyPair().secretKey;
    const store = createSessionStore();
    seedRelay(store, { usk, workspaceId: "w-1", org: tree });
    store.getState().setActiveProjectKey("org:p1");

    const puts: unknown[] = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (method === "PUT") {
        puts.push(JSON.parse(init!.body as string));
        return { ok: true, status: 200, json: async () => ({ updatedAt: "T1" }) } as Response;
      }
      return { ok: false, status: 404, json: async () => ({}) } as Response; // authoritative absence
    }) as unknown as typeof fetch;

    let roaming: LayoutRoaming | undefined;
    const createRoaming = vi.fn((c: LayoutRoamingConfig): LayoutRoaming => {
      roaming = createLayoutRoaming(c);
      return roaming;
    });
    const { effects, buckets } = fakeEffects();
    const wiring = wireContextLayout(store, RELAY_URL, {
      effects,
      fetchImpl,
      createRoaming,
      authenticate: async () => "tok",
    });

    wiring.refreshRoaming();
    // The 404 opens the upload gate; wait for both prefetched keys to settle.
    await vi.waitFor(() => expect((fetchImpl as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThanOrEqual(2));

    await wiring.switchTo("other");
    // Captured with no synced base - which is <= anything the cache will ever hold.
    expect(buckets.get(`${RELAY_URL}|org:p1`)?.baseUpdatedAt).toBeNull();
    // The push-ack lands in the cache, never directly in the bucket.
    await vi.waitFor(() => expect(roaming!.resolveRemote("org:p1")?.updatedAt).toBe("T1"));
    expect(puts).toHaveLength(1);
    expect(buckets.get(`${RELAY_URL}|org:p1`)?.baseUpdatedAt).toBeNull();
    // The wiring threads the workspace + project into the seal (spec §5): the
    // pushed blob opens only under its own scope and is foreign anywhere else.
    const pushed = (puts[0] as { ciphertext: string }).ciphertext;
    expect(openLayout(pushed, usk, { workspaceId: "w-1", projectId: "p1" })).toMatchObject({
      groups: [{ tabs: [{ path: "/live.ts" }] }],
    });
    expect(openLayout(pushed, usk, { workspaceId: "w-1", projectId: "p2" })).toBe("foreign");

    await wiring.switchTo("org:p1");
    // Resolve saw remote(T1, same content) beat local(base null): the bucket's base is repaired
    // to exactly the cache's stamp - never past it.
    const bucket = buckets.get(`${RELAY_URL}|org:p1`);
    expect(bucket?.baseUpdatedAt).toBe("T1");
    expect(bucket?.baseUpdatedAt).toBe(roaming!.resolveRemote("org:p1")?.updatedAt);
    expect(effects.restore).toHaveBeenCalled();
  });
});
