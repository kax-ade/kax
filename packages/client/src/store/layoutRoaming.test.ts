// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { generateSigningKeyPair } from "@cadre/crypto";
import { createLayoutRoaming } from "./layoutRoaming.js";
import { sealLayout } from "../crypto/layoutSeal.js";
import { LAYOUT_SNAPSHOT_VERSION, type LayoutSnapshot } from "../workbench/layoutSnapshot.js";

const usk = generateSigningKeyPair().secretKey;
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
    token: "jwt",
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
        body: { ciphertext: sealLayout(snap, usk), updatedAt: "T1" },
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
        body: { ciphertext: sealLayout(snap, usk), updatedAt: "T3" },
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
        body: { ciphertext: sealLayout(snap, stranger), updatedAt: "T1" },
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

  it("non-org keys are ignored (cwd: projects do not roam, spec §4)", async () => {
    const { roaming, calls } = roamingHarness({});
    await roaming.prefetch(["cwd:/repo"]);
    roaming.push("cwd:/repo", { snapshot: snap, baseUpdatedAt: null });
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toHaveLength(0);
  });
});
