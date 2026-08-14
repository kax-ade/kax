// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { generateSigningKeyPair } from "@cadre/crypto";
import { createLayoutRoaming } from "./layoutRoaming.js";
import { openLayout, sealLayout } from "../crypto/layoutSeal.js";
import { LAYOUT_SNAPSHOT_VERSION, type LayoutSnapshot } from "../workbench/layoutSnapshot.js";

const usk = generateSigningKeyPair().secretKey;
/** The scope every blob in this suite is bound to (fix: relay blob-swap, spec §5). */
const SCOPE = { workspaceId: "ws-1", projectId: "p1" };
const snap: LayoutSnapshot = {
  v: LAYOUT_SNAPSHOT_VERSION,
  savedAt: "2026-08-13T00:00:00.000Z",
  viewport: { w: 800, h: 600 },
  geometry: { orientation: "horizontal", nodes: [{ fraction: 1 }] },
  maximizedGroup: null,
  groups: [{ tabs: [{ kind: "file", machineId: "m", path: "/r.ts", pinned: false }], active: 0 }],
  activeGroup: 0,
  latent: [],
};

function roamingHarness(routes: Record<string, { status: number; body?: unknown }>) {
  const calls: Array<{ method: string; url: string; body?: unknown }> = [];
  const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    calls.push({ method, url, body: init?.body ? JSON.parse(init.body as string) : undefined });
    const route = routes[`${method} ${url}`] ?? { status: 404 };
    return {
      ok: route.status < 400,
      status: route.status,
      json: async () => route.body ?? {},
    } as Response;
  });
  const roaming = createLayoutRoaming({
    relayUrl: "https://relay",
    getToken: async () => "jwt",
    workspaceId: "ws-1",
    usk,
    fetchFn: fetchFn as unknown as typeof fetch,
  });
  return { roaming, calls };
}

describe("layout roaming", () => {
  it("prefetch fills the cache and opens the gate; resolveRemote decrypts", async () => {
    const { roaming } = roamingHarness({
      "GET https://relay/workspaces/ws-1/projects/p1/layout": {
        status: 200,
        body: { ciphertext: sealLayout(snap, usk, SCOPE), updatedAt: "T1" },
      },
    });
    await roaming.prefetch(["org:p1"]);
    expect(roaming.resolveRemote("org:p1")).toMatchObject({ updatedAt: "T1" });
    expect((roaming.resolveRemote("org:p1")?.snapshot as LayoutSnapshot).groups[0]?.tabs[0])
      .toMatchObject({ path: "/r.ts" });
  });

  it("a 404 is authoritative: cache empty, gate open (spec §6.1)", async () => {
    const { roaming, calls } = roamingHarness({});
    await roaming.prefetch(["org:p1"]);
    expect(roaming.resolveRemote("org:p1")).toBeUndefined();
    roaming.push("org:p1", { snapshot: snap, baseUpdatedAt: null });
    await vi.waitFor(() => {
      expect(calls.some((c) => c.method === "PUT")).toBe(true);
    });
  });

  it("push is refused while the gate is closed — no blind writes (Codex F2)", async () => {
    const { roaming, calls } = roamingHarness({});
    roaming.push("org:p1", { snapshot: snap, baseUpdatedAt: null }); // never fetched
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.filter((c) => c.method === "PUT")).toHaveLength(0);
  });

  it("push sends baseUpdatedAt and adopts the acked updatedAt into the cache", async () => {
    const { roaming, calls } = roamingHarness({
      "GET https://relay/workspaces/ws-1/projects/p1/layout": { status: 404 },
      "PUT https://relay/workspaces/ws-1/projects/p1/layout": { status: 200, body: { updatedAt: "T2" } },
    });
    await roaming.prefetch(["org:p1"]);
    roaming.push("org:p1", { snapshot: snap, baseUpdatedAt: null });
    await vi.waitFor(() => {
      const put = calls.find((c) => c.method === "PUT");
      expect(put?.body).toMatchObject({ baseUpdatedAt: null });
    });
    await vi.waitFor(() => {
      expect(roaming.resolveRemote("org:p1")?.updatedAt).toBe("T2");
    });
  });

  it("a 409 refetches and the remote wins in the cache (spec §4)", async () => {
    const { roaming } = roamingHarness({
      "GET https://relay/workspaces/ws-1/projects/p1/layout": {
        status: 200,
        body: { ciphertext: sealLayout(snap, usk, SCOPE), updatedAt: "T3" },
      },
      "PUT https://relay/workspaces/ws-1/projects/p1/layout": { status: 409, body: { updatedAt: "T3" } },
    });
    await roaming.prefetch(["org:p1"]);
    roaming.push("org:p1", { snapshot: snap, baseUpdatedAt: "T1" });
    await vi.waitFor(() => {
      expect(roaming.resolveRemote("org:p1")?.updatedAt).toBe("T3");
    });
  });

  it("an undecryptable blob resolves as foreign (fail closed, never clean-overwrite)", async () => {
    const stranger = generateSigningKeyPair().secretKey;
    const { roaming } = roamingHarness({
      "GET https://relay/workspaces/ws-1/projects/p1/layout": {
        status: 200,
        body: { ciphertext: sealLayout(snap, stranger, SCOPE), updatedAt: "T1" },
      },
    });
    await roaming.prefetch(["org:p1"]);
    expect(roaming.resolveRemote("org:p1")?.snapshot).toBe("foreign");
  });

  it("awaitFirstFetch resolves immediately once fetched and times out when never fetched", async () => {
    const { roaming } = roamingHarness({});
    await roaming.prefetch(["org:p1"]);
    await roaming.awaitFirstFetch("org:p1", 5); // resolved, no wait
    const start = Date.now();
    await roaming.awaitFirstFetch("org:never", 30);
    expect(Date.now() - start).toBeGreaterThanOrEqual(25);
  });

  it("a failed fetch (network error, not 404) keeps the gate closed — push refused", async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error("network down");
    });
    const roaming = createLayoutRoaming({
      relayUrl: "https://relay",
      getToken: async () => "jwt",
      workspaceId: "ws-1",
      usk,
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    await roaming.prefetch(["org:p1"]);
    roaming.push("org:p1", { snapshot: snap, baseUpdatedAt: null });
    await new Promise((r) => setTimeout(r, 20));
    const puts = fetchFn.mock.calls.filter(
      (args) => ((args as unknown[])[1] as RequestInit | undefined)?.method === "PUT",
    );
    expect(puts).toHaveLength(0);
  });

  it("a stale prefetch failure does not close a gate re-armed by a newer prefetch", async () => {
    let getCalls = 0;
    const methods: string[] = [];
    let failFirst!: (err: Error) => void;
    const firstFailure = new Promise<Response>((_, reject) => {
      failFirst = reject;
    });
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      methods.push(method);
      if (method === "GET") {
        getCalls += 1;
        if (getCalls === 1) return firstFailure; // first attempt: fails, slowly
        return {
          ok: true,
          status: 200,
          json: async () => ({ ciphertext: sealLayout(snap, usk, SCOPE), updatedAt: "T1" }),
        } as Response;
      }
      return { ok: true, status: 200, json: async () => ({ updatedAt: "T2" }) } as Response;
    });
    const roaming = createLayoutRoaming({
      relayUrl: "https://relay",
      getToken: async () => "jwt",
      workspaceId: "ws-1",
      usk,
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    const first = roaming.prefetch(["org:p1"]); // still in flight when...
    await roaming.prefetch(["org:p1"]); // ...a re-prefetch succeeds and re-arms the gate
    failFirst(new Error("network"));
    await first;
    // The authoritative answer is cached AND the gate stays open: the stale
    // failure must not delete the newer attempt's fetched entry.
    expect(roaming.resolveRemote("org:p1")).toMatchObject({ updatedAt: "T1" });
    roaming.push("org:p1", { snapshot: snap, baseUpdatedAt: "T1" });
    await vi.waitFor(() => {
      expect(methods.filter((m) => m === "PUT")).toHaveLength(1);
    });
  });

  it("push refuses a noUpload bucket itself (spec §7 foreign guard)", async () => {
    const { roaming, calls } = roamingHarness({}); // 404 → gate open
    await roaming.prefetch(["org:p1"]);
    roaming.push("org:p1", { snapshot: snap, baseUpdatedAt: "T1", noUpload: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.filter((c) => c.method === "PUT")).toHaveLength(0);
  });

  it("a GET 500 keeps the gate closed — push refused", async () => {
    const { roaming, calls } = roamingHarness({
      "GET https://relay/workspaces/ws-1/projects/p1/layout": { status: 500 },
    });
    await roaming.prefetch(["org:p1"]);
    expect(roaming.resolveRemote("org:p1")).toBeUndefined();
    roaming.push("org:p1", { snapshot: snap, baseUpdatedAt: null });
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.filter((c) => c.method === "PUT")).toHaveLength(0);
  });

  it("a PUT failure that is not a 409 warns and leaves the cache unchanged", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { roaming, calls } = roamingHarness({
        "GET https://relay/workspaces/ws-1/projects/p1/layout": { status: 404 },
        "PUT https://relay/workspaces/ws-1/projects/p1/layout": { status: 500 },
      });
      await roaming.prefetch(["org:p1"]);
      roaming.push("org:p1", { snapshot: snap, baseUpdatedAt: null });
      await vi.waitFor(() => {
        expect(calls.some((c) => c.method === "PUT")).toBe(true);
      });
      await vi.waitFor(() => {
        expect(warn).toHaveBeenCalledWith("[cadre] layout push failed", 500);
      });
      expect(roaming.resolveRemote("org:p1")).toBeUndefined();
    } finally {
      warn.mockRestore();
    }
  });

  it("after a 409 whose refetch fails, the gate stays open and a later push retries", async () => {
    let gets = 0;
    const methods: string[] = [];
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      methods.push(method);
      if (method === "GET") {
        gets += 1;
        if (gets === 1) return { ok: false, status: 404, json: async () => ({}) } as Response; // prefetch: gate opens
        throw new Error("network"); // the 409-triggered refetch fails
      }
      return { ok: false, status: 409, json: async () => ({ updatedAt: "T9" }) } as Response;
    });
    const roaming = createLayoutRoaming({
      relayUrl: "https://relay",
      getToken: async () => "jwt",
      workspaceId: "ws-1",
      usk,
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    await roaming.prefetch(["org:p1"]);
    roaming.push("org:p1", { snapshot: snap, baseUpdatedAt: "T1" });
    await vi.waitFor(() => {
      expect(methods.filter((m) => m === "PUT")).toHaveLength(1);
    });
    await new Promise((r) => setTimeout(r, 10)); // let the failed refetch settle
    roaming.push("org:p1", { snapshot: snap, baseUpdatedAt: "T1" });
    await vi.waitFor(() => {
      expect(methods.filter((m) => m === "PUT")).toHaveLength(2);
    });
  });

  it("a blob sealed for another project resolves as foreign (relay blob-swap, spec §5)", async () => {
    // Same user, same key: without the scope binding this would decrypt fine
    // and clean-overwrite project p1's layout with p2's.
    const { roaming } = roamingHarness({
      "GET https://relay/workspaces/ws-1/projects/p1/layout": {
        status: 200,
        body: { ciphertext: sealLayout(snap, usk, { workspaceId: "ws-1", projectId: "p2" }), updatedAt: "T1" },
      },
    });
    await roaming.prefetch(["org:p1"]);
    expect(roaming.resolveRemote("org:p1")?.snapshot).toBe("foreign");
  });

  it("rapid same-base pushes: the newer capture wins via the 409 retry (LWW)", async () => {
    // Rapid A→B→A→B: two captures for one key push with the same base before
    // the first ack. Unserialized, the older commits, the newer 409s, the
    // refetch crowns the OLDER as remote-wins — the newest arrangement lost.
    // Serialized + retried, the newer push 409s against the older's commit,
    // refetches, and RE-PUTs with the refreshed base: under LWW it IS the
    // latest write, so it must win.
    const newer: LayoutSnapshot = {
      ...snap,
      groups: [{ tabs: [{ kind: "file", machineId: "m", path: "/newer.ts", pinned: false }], active: 0 }],
    };
    let server: { cipher: string; updatedAt: string } | undefined;
    let stamp = 0;
    const fetchFn = vi.fn(async (_url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (method === "GET") {
        if (server === undefined) return { ok: false, status: 404, json: async () => ({}) } as Response;
        const current = server;
        return { ok: true, status: 200, json: async () => ({ ciphertext: current.cipher, updatedAt: current.updatedAt }) } as Response;
      }
      const body = JSON.parse(init!.body as string) as { ciphertext: string; baseUpdatedAt: string | null };
      if ((server?.updatedAt ?? null) !== body.baseUpdatedAt) {
        return { ok: false, status: 409, json: async () => ({}) } as Response;
      }
      stamp += 1;
      server = { cipher: body.ciphertext, updatedAt: `T${stamp}` };
      const committed = server;
      return { ok: true, status: 200, json: async () => ({ updatedAt: committed.updatedAt }) } as Response;
    });
    const roaming = createLayoutRoaming({
      relayUrl: "https://relay",
      getToken: async () => "jwt",
      workspaceId: "ws-1",
      usk,
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    await roaming.prefetch(["org:p1"]); // 404: gate opens, base is null
    roaming.push("org:p1", { snapshot: snap, baseUpdatedAt: null });
    roaming.push("org:p1", { snapshot: newer, baseUpdatedAt: null }); // same base, before any ack
    await vi.waitFor(() => {
      expect(roaming.resolveRemote("org:p1")?.updatedAt).toBe("T2");
    });
    // The relay holds the NEWER capture, and the cache agrees.
    expect(openLayout(server!.cipher, usk, SCOPE)).toEqual(newer);
    expect(roaming.resolveRemote("org:p1")?.snapshot).toEqual(newer);
  });

  it("a delayed stale GET does not regress a newer cache entry", async () => {
    let releaseGet!: () => void;
    const held = new Promise<void>((resolve) => { releaseGet = resolve; });
    const staleCipher = sealLayout(snap, usk, SCOPE);
    const fetchFn = vi.fn(async (_url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (method === "GET") {
        await held; // the prefetch GET is slow...
        return { ok: true, status: 200, json: async () => ({ ciphertext: staleCipher, updatedAt: "T1" }) } as Response;
      }
      return { ok: true, status: 200, json: async () => ({ updatedAt: "T2" }) } as Response;
    });
    const roaming = createLayoutRoaming({
      relayUrl: "https://relay",
      getToken: async () => "jwt",
      workspaceId: "ws-1",
      usk,
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    const prefetching = roaming.prefetch(["org:p1"]); // gate armed at registration
    const newer: LayoutSnapshot = { ...snap, savedAt: "2026-08-14T00:00:00.000Z" };
    roaming.push("org:p1", { snapshot: newer, baseUpdatedAt: "T1" }); // ...while a push acks T2
    await vi.waitFor(() => {
      expect(roaming.resolveRemote("org:p1")?.updatedAt).toBe("T2");
    });
    releaseGet();
    await prefetching;
    // One server clock mints both stamps as ISO strings, so lexicographic
    // comparison is chronological: T1 < T2, the stale GET must not win.
    expect(roaming.resolveRemote("org:p1")?.updatedAt).toBe("T2");
    expect(roaming.resolveRemote("org:p1")?.snapshot).toEqual(newer);
  });

  it("non-org keys are ignored (cwd: projects do not roam, spec §4)", async () => {
    const { roaming, calls } = roamingHarness({});
    await roaming.prefetch(["cwd:/repo"]);
    roaming.push("cwd:/repo", { snapshot: snap, baseUpdatedAt: null });
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toHaveLength(0);
  });
});
