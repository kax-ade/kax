import { describe, expect, it } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";
import type { ConfigStore } from "./configStore.js";
import {
  createRelaySnapshotStore,
  SNAPSHOT_MAX_BYTES,
  SNAPSHOT_VERSION,
  TRANSCRIPT_MAX_BYTES,
  TRANSCRIPT_MAX_EVENTS,
  type RelaySnapshot,
} from "./relaySnapshot.js";

/**
 * A `ConfigStore` that behaves like the real ones in the two ways that matter here: `read` answers
 * `undefined` for an absent document (never `null`), and `list` reports **document names**, prefixed,
 * the way both the Tauri and `localStorage` implementations do.
 */
function fakeConfig(external = true): ConfigStore & { docs: Map<string, string> } {
  const docs = new Map<string, string>();
  return {
    docs,
    external,
    async read(name) { return docs.get(name); },
    async write(name, body) { docs.set(name, body); },
    async list(prefix) {
      return [...docs]
        .filter(([name]) => name.startsWith(`${prefix}/`))
        .map(([name, contents]) => ({ name, contents }))
        .sort((a, b) => a.name.localeCompare(b.name));
    },
    async remove(name) { docs.delete(name); },
    async importLegacyThemes() { return 0; },
  };
}

it.each([false, true])("coalesces overlapping transcript saves after a pending write (failure=%s)", async (failFirst) => {
  const config = fakeConfig();
  const writes: { name: string; body: string; finish(): void }[] = [];
  config.write = (name, body) => new Promise<void>((resolve, reject) => {
    const index = writes.length;
    writes.push({ name, body, finish() {
      if (failFirst && index === 0) reject(new Error("disk busy"));
      else { config.docs.set(name, body); resolve(); }
    } });
  });
  const store = createRelaySnapshotStore(config);
  const saves = [1, 2, 3].map((takenAt) => store.saveTranscript("s", "m", "chat", { takenAt, events: [] }));
  expect(writes).toHaveLength(1);
  writes[0]!.finish();
  await Promise.resolve();
  await Promise.resolve();
  expect(writes).toHaveLength(2);
  expect(JSON.parse(writes[1]!.body).takenAt).toBe(3);
  writes[1]!.finish();
  await Promise.all(saves);
  expect((await store.loadTranscript("s", "m", "chat"))?.takenAt).toBe(3);
});

const snapshot: RelaySnapshot = {
  version: SNAPSHOT_VERSION,
  takenAt: 1_000,
  machines: [{ machineId: "m1", name: "workstation", online: true } as never],
  sessions: {},
  projects: {},
};

it("clearing a relay also clears a preview whose write was still pending", async () => {
  const config = fakeConfig();
  const writes: (() => void)[] = [];
  config.write = (name, body) => new Promise<void>((resolve) => {
    writes.push(() => { config.docs.set(name, body); resolve(); });
  });
  const store = createRelaySnapshotStore(config);
  const first = store.saveTranscript("s", "m", "chat", { takenAt: 1, events: [] });
  const next = store.saveTranscript("s", "m", "chat", { takenAt: 2, events: [] });
  const cleared = store.clear("s");
  writes[0]!();
  await Promise.resolve();
  await Promise.resolve();
  writes[1]?.();
  await Promise.all([first, next, cleared]);
  expect(config.docs.size).toBe(0);
});

/** An event of a stated serialised size, so the byte cap can be exercised deterministically. */
function fatEvent(seq: number, bytes: number): SessionEventMsg {
  return { seq, payload: "x".repeat(bytes) } as unknown as SessionEventMsg;
}

describe("relay snapshot store", () => {
  it("round-trips a snapshot, scoped to one server", async () => {
    const config = fakeConfig();
    const store = createRelaySnapshotStore(config);
    await store.save("srv1", snapshot);
    expect(await store.load("srv1")).toEqual(snapshot);
    expect(await store.load("srv2")).toBeUndefined();
  });

  it("discards a document from another version rather than half-reading it", async () => {
    const config = fakeConfig();
    const store = createRelaySnapshotStore(config);
    await store.save("srv1", { ...snapshot, version: 99 as never });
    expect(await store.load("srv1")).toBeUndefined();
  });

  it("discards a document that is not JSON", async () => {
    const config = fakeConfig();
    await config.write("snapshots/srv1", "{not json");
    expect(await createRelaySnapshotStore(config).load("srv1")).toBeUndefined();
  });

  it("tolerates a snapshot missing its optional collections", async () => {
    const config = fakeConfig();
    const store = createRelaySnapshotStore(config);
    await store.save("srv1", { version: SNAPSHOT_VERSION, takenAt: 5, machines: [], sessions: {}, projects: {} });
    const [name] = [...config.docs.keys()];
    await config.write(name!, JSON.stringify({ version: SNAPSHOT_VERSION, serverId: "srv1", takenAt: 5, machines: [] }));
    // A malformed field costs a stale row, not a boot failure — see the module header.
    expect(await store.load("srv1")).toEqual({
      version: SNAPSHOT_VERSION, takenAt: 5, machines: [], sessions: {}, projects: {}, org: undefined,
    });
  });

  it("round-trips a transcript and keeps servers apart", async () => {
    const store = createRelaySnapshotStore(fakeConfig());
    const events = [fatEvent(1, 4)];
    await store.saveTranscript("srv1", "m1", "s1", { takenAt: 7, events });
    expect(await store.loadTranscript("srv1", "m1", "s1")).toEqual({ takenAt: 7, events });
    expect(await store.loadTranscript("srv2", "m1", "s1")).toBeUndefined();
    expect(await store.loadTranscript("srv1", "m2", "s1")).toBeUndefined();
    expect(await store.loadTranscript("srv1", "m1", "s2")).toBeUndefined();
  });

  /**
   * The digest collision guard. Written under one triple, read under another that hashes the same —
   * simulated by rewriting the stored triple, because a real collision cannot be conjured on demand.
   * Serving these events would show one conversation under another session's name.
   */
  it("treats a digest collision as a miss rather than serving the wrong conversation", async () => {
    const config = fakeConfig();
    const store = createRelaySnapshotStore(config);
    await store.saveTranscript("srv1", "m1", "s1", { takenAt: 7, events: [fatEvent(1, 4)] });
    const [name, body] = [...config.docs].find(([key]) => key.startsWith("relaytx/"))!;
    config.docs.set(name, JSON.stringify({ ...JSON.parse(body), sessionId: "somebody-else" }));
    expect(await store.loadTranscript("srv1", "m1", "s1")).toBeUndefined();
  });

  it("keeps only the newest events past the count cap", async () => {
    const store = createRelaySnapshotStore(fakeConfig());
    const events = Array.from({ length: TRANSCRIPT_MAX_EVENTS + 10 }, (_, index) => fatEvent(index, 1));
    await store.saveTranscript("srv1", "m1", "s1", { takenAt: 1, events });
    const held = await store.loadTranscript("srv1", "m1", "s1");
    expect(held?.events).toHaveLength(TRANSCRIPT_MAX_EVENTS);
    // The *newest* survive: an offline reader is coming back to the end of a conversation.
    expect((held?.events.at(-1) as unknown as { seq: number }).seq).toBe(TRANSCRIPT_MAX_EVENTS + 9);
    expect((held?.events[0] as unknown as { seq: number }).seq).toBe(10);
  });

  /**
   * The cap the shell actually enforces. Ten events of 64 KiB are only ten events — under the count
   * cap — and 640 KiB, which `config.rs` refuses outright at 512 KiB. Without the byte trim this
   * write would fail on every attempt, silently.
   */
  it("trims to the byte ceiling even when the event count is small", async () => {
    const config = fakeConfig();
    const store = createRelaySnapshotStore(config);
    const events = Array.from({ length: 10 }, (_, index) => fatEvent(index, 64 * 1024));
    await store.saveTranscript("srv1", "m1", "s1", { takenAt: 1, events });
    const held = await store.loadTranscript("srv1", "m1", "s1");
    expect(held).toBeDefined();
    const [, body] = [...config.docs].find(([key]) => key.startsWith("relaytx/"))!;
    expect(body.length).toBeLessThanOrEqual(TRANSCRIPT_MAX_BYTES);
    expect(held!.events.length).toBeLessThan(10);
    // Still the tail of the conversation.
    expect((held!.events.at(-1) as unknown as { seq: number }).seq).toBe(9);
  });

  /**
   * **The cap is in bytes, because that is what the shell measures.**
   *
   * `config.rs` compares `body.len()` — UTF-8 bytes — while `String.length` is UTF-16 code units. A
   * CJK conversation is three bytes a character, so ten events of 64k characters is 640k units and
   * nearly 2 MiB: it passed a `.length` check, was refused by the shell, and the trim loop never
   * ran — leaving transcript caching silently and permanently dead for that content. This repo
   * ships a `zh-CN` catalog, so it is the ordinary case rather than a pathological one. Raised by an
   * independent review.
   */
  it("measures the transcript in bytes, not UTF-16 units", async () => {
    const config = fakeConfig();
    const store = createRelaySnapshotStore(config);
    // Just under the ceiling counted as units, comfortably over it counted as bytes.
    /*
      Several events rather than one, so "trimmed to fit" is a reachable outcome: a *single*
      oversized event is declined outright, and an assertion that tolerated an absent document
      would pass if transcript caching stopped working altogether - which is the very failure this
      case exists to guard against. Raised by a second review.
    */
    const events = Array.from({ length: 8 }, (_, index) => (
      { seq: index, payload: "汉".repeat(40 * 1024) } as unknown as SessionEventMsg
    ));
    await store.saveTranscript("srv1", "m1", "s1", { takenAt: 1, events });
    const [, body] = [...config.docs].find(([key]) => key.startsWith("relaytx/")) ?? [];
    // Written - the whole point is that this content is cacheable at all.
    expect(body).toBeDefined();
    // 320k characters is under the cap counted as UTF-16 units and nearly a megabyte counted as
    // bytes, so a `.length` check would have written a document the shell refuses.
    expect(new TextEncoder().encode(body!).length).toBeLessThanOrEqual(TRANSCRIPT_MAX_BYTES);
    const held = await store.loadTranscript("srv1", "m1", "s1");
    expect(held!.events.length).toBeLessThan(8);
    expect(held!.events.length).toBeGreaterThan(0);
  });

  it("keeps round metadata only when the complete preview fits", async () => {
    const store = createRelaySnapshotStore(fakeConfig());
    const preview = { seq: 1, ts: "2026-10-01T10:00:00Z", event: { kind: "assistant_text" as const, data: { text: "answer" } } };
    const rounds = [{ id: "r", head: preview, tail: preview, response: preview, startedAt: preview.ts,
      endedAt: preview.ts, complete: true, toolCalls: 0, truncated: false }];
    await store.saveTranscript("srv1", "m1", "s1", { takenAt: 1, events: [fatEvent(1, 4)], rounds });
    expect((await store.loadTranscript("srv1", "m1", "s1"))?.rounds).toEqual(rounds);
    await store.saveTranscript("srv1", "m1", "s1", { takenAt: 2,
      events: Array.from({ length: 8 }, (_, i) => fatEvent(i, TRANSCRIPT_MAX_BYTES / 4)), rounds });
    const trimmed = await store.loadTranscript("srv1", "m1", "s1");
    expect(trimmed!.events.length).toBeLessThan(8);
    expect(trimmed?.rounds).toBeUndefined();
  });

  it("writes nothing when even one event is over the ceiling", async () => {
    const config = fakeConfig();
    const store = createRelaySnapshotStore(config);
    await store.saveTranscript("srv1", "m1", "s1", { takenAt: 1, events: [fatEvent(1, TRANSCRIPT_MAX_BYTES + 10)] });
    // The shell would refuse it, so attempting it every time would be a guaranteed failure.
    expect([...config.docs].some(([key]) => key.startsWith("relaytx/"))).toBe(false);
  });

  it("writes no transcript at all when the config store is not external", async () => {
    const config = fakeConfig(false);
    const store = createRelaySnapshotStore(config);
    await store.saveTranscript("srv1", "m1", "s1", { takenAt: 1, events: [fatEvent(1, 4)] });
    // A browser tab's ~5 MiB is for all of CADRE's config; one conversation would eat it.
    expect(config.docs.size).toBe(0);
  });

  it("prunes this relay's transcripts outside the keep list and leaves another relay's alone", async () => {
    const store = createRelaySnapshotStore(fakeConfig());
    await store.saveTranscript("srv1", "m1", "keep", { takenAt: 1, events: [fatEvent(1, 4)] });
    await store.saveTranscript("srv1", "m1", "drop", { takenAt: 1, events: [fatEvent(2, 4)] });
    await store.saveTranscript("srv2", "m1", "theirs", { takenAt: 1, events: [fatEvent(3, 4)] });
    await store.prune("srv1", [["m1", "keep"]]);
    expect(await store.loadTranscript("srv1", "m1", "keep")).toBeDefined();
    expect(await store.loadTranscript("srv1", "m1", "drop")).toBeUndefined();
    expect(await store.loadTranscript("srv2", "m1", "theirs")).toBeDefined();
  });

  it("prunes a server down to its most recently written transcripts, and no other server's", async () => {
    const store = createRelaySnapshotStore(fakeConfig());
    // Written out of name order, so a prune that kept by name rather than by stamp would fail.
    await store.saveTranscript("local", "m1", "newest", { takenAt: 30, events: [fatEvent(1, 4)] });
    await store.saveTranscript("local", "m1", "oldest", { takenAt: 10, events: [fatEvent(2, 4)] });
    await store.saveTranscript("local", "m1", "middle", { takenAt: 20, events: [fatEvent(3, 4)] });
    await store.saveTranscript("srv2", "m1", "theirs", { takenAt: 1, events: [fatEvent(4, 4)] });
    await store.pruneOldest("local", 2);
    expect(await store.loadTranscript("local", "m1", "newest")).toBeDefined();
    expect(await store.loadTranscript("local", "m1", "middle")).toBeDefined();
    expect(await store.loadTranscript("local", "m1", "oldest")).toBeUndefined();
    expect(await store.loadTranscript("srv2", "m1", "theirs")).toBeDefined();
  });

  it("prunes nothing while a server is within its bound", async () => {
    const config = fakeConfig();
    const store = createRelaySnapshotStore(config);
    await store.saveTranscript("local", "m1", "a", { takenAt: 1, events: [fatEvent(1, 4)] });
    await store.saveTranscript("local", "m1", "b", { takenAt: 2, events: [fatEvent(2, 4)] });
    await store.pruneOldest("local", 2);
    expect(config.docs.size).toBe(2);
  });

  it("clears one server's snapshot and transcripts, and only that server's", async () => {
    const store = createRelaySnapshotStore(fakeConfig());
    await store.save("srv1", snapshot);
    await store.saveTranscript("srv1", "m1", "s1", { takenAt: 1, events: [fatEvent(1, 4)] });
    await store.save("srv2", snapshot);
    await store.saveTranscript("srv2", "m1", "s1", { takenAt: 1, events: [fatEvent(1, 4)] });
    await store.clear("srv1");
    expect(await store.load("srv1")).toBeUndefined();
    expect(await store.loadTranscript("srv1", "m1", "s1")).toBeUndefined();
    expect(await store.load("srv2")).toEqual(snapshot);
    expect(await store.loadTranscript("srv2", "m1", "s1")).toBeDefined();
  });

  it("swallows a failed write rather than rejecting into a caller that cannot report it", async () => {
    const config = fakeConfig();
    config.write = async () => { throw new Error("disk full"); };
    const store = createRelaySnapshotStore(config);
    await expect(store.save("srv1", snapshot)).resolves.toBeUndefined();
    await expect(store.saveTranscript("srv1", "m1", "s1", { takenAt: 1, events: [fatEvent(1, 4)] }))
      .resolves.toBeUndefined();
  });

  it("swallows a failed list and a failed remove", async () => {
    const config = fakeConfig();
    config.list = async () => { throw new Error("no directory"); };
    const store = createRelaySnapshotStore(config);
    await expect(store.prune("srv1", [])).resolves.toBeUndefined();
    await expect(store.clear("srv1")).resolves.toBeUndefined();
  });

  /**
   * The shell refuses a name segment over 64 characters, so a name built from three cuids (77) would
   * fail on every write. This is the regression fence for that: whatever the ids, both segments stay
   * inside the grammar the shell enforces.
   */
  it("names documents within the shell's grammar whatever the ids look like", async () => {
    const config = fakeConfig();
    const store = createRelaySnapshotStore(config);
    const long = "c".repeat(80);
    await store.save(long, snapshot);
    await store.saveTranscript(long, `m${"9".repeat(60)}`, `s${"8".repeat(60)}`, { takenAt: 1, events: [fatEvent(1, 4)] });
    for (const name of config.docs.keys()) {
      const segments = name.split("/");
      expect(segments).toHaveLength(2);
      for (const part of segments) {
        expect(part.length).toBeLessThanOrEqual(64);
        expect(part).toMatch(/^[A-Za-z0-9._][A-Za-z0-9._-]*$/);
      }
    }
    // And a name that had to be folded still round-trips.
    expect(await store.load(long)).toEqual(snapshot);
  });

  /**
   * **The roster document needs a cap too, and it had none.**
   *
   * "The roster is small, bounded by the workspace" was an assumption. The document carries every
   * session and every project plus the org tree, which crosses the shell's 512 KiB refusal somewhere
   * around fifteen hundred sessions — after which the write is refused, the failure is swallowed, and
   * the workspace silently has no cached roster at all. For exactly the large multi-machine
   * workspaces this feature is aimed at. Raised by an independent review.
   */
  it("trims a roster that would be refused, keeping the newest sessions", async () => {
    const config = fakeConfig();
    const store = createRelaySnapshotStore(config);
    const sessions = Array.from({ length: 4_000 }, (_, index) => ({
      sessionId: `s-${index}`,
      machineId: "m1",
      vendor: "claude",
      cwd: "C:/some/reasonably/long/path/to/a/checkout",
      name: `a session with a name of about the length a real one has ${index}`,
      status: "running",
      // Ascending, so the highest indices are the newest and must be the survivors.
      startedAt: new Date(1_000_000 + index * 1_000).toISOString(),
      lastSeq: 0,
      state: "alive",
    })) as unknown as RelaySnapshot["sessions"][string];
    await store.save("srv1", { ...snapshot, sessions: { m1: sessions } });

    const [, body] = [...config.docs].find(([key]) => key.startsWith("snapshots/"))!;
    // Written rather than refused, which is the whole point.
    expect(new TextEncoder().encode(body).length).toBeLessThanOrEqual(SNAPSHOT_MAX_BYTES);
    const held = (await store.load("srv1"))!;
    const kept = held.sessions.m1!;
    expect(kept.length).toBeLessThan(4_000);
    expect(kept.length).toBeGreaterThan(0);
    // The machine roster is never what gets dropped: the sidebar cannot draw a single row without it.
    expect(held.machines).toHaveLength(snapshot.machines.length);
    // And the newest survive, not an arbitrary slice of insertion order.
    expect(kept.some((session) => session.sessionId === "s-3999")).toBe(true);
    expect(kept.some((session) => session.sessionId === "s-0")).toBe(false);
  });

  it("leaves a roster that already fits exactly as it is", async () => {
    const config = fakeConfig();
    const store = createRelaySnapshotStore(config);
    const small = { ...snapshot, sessions: { m1: [] } };
    await store.save("srv1", small);
    expect(await store.load("srv1")).toEqual(small);
  });

  it("folds a name that would otherwise start with a character the shell refuses", async () => {
    const config = fakeConfig();
    await createRelaySnapshotStore(config).save("-nasty", snapshot);
    const [name] = [...config.docs.keys()];
    expect(name.split("/")[1]?.startsWith("-")).toBe(false);
  });
});
