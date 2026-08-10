import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteConversationStore } from "./store.js";

const dirs: string[] = [];
const stores: SqliteConversationStore[] = [];

function tempStore(): { store: SqliteConversationStore; dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "cadre-conv-"));
  dirs.push(dir);
  const path = join(dir, "nested", "cadre.db");
  const store = new SqliteConversationStore(path);
  stores.push(store);
  return { store, dir, path };
}

afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("SqliteConversationStore", () => {
  it("creates no database until something is written", async () => {
    // A host constructed and thrown away — every test that builds one — must not leave a file in a
    // real home directory, and a daemon that never persists must not need node:sqlite to boot.
    const { path } = tempStore();
    expect(existsSync(path)).toBe(false);
  });

  it("keeps exactly one live binding per conversation across a rebind (I1)", async () => {
    const { store } = tempStore();
    await store.createConversation({ id: "c-1", at: "T0" });
    await store.openBinding("c-1", { vendor: "claude", mode: "sdk" }, "T1");
    await store.openBinding("c-1", { vendor: "claude", mode: "pty", model: "opus" }, "T2");

    expect(await store.liveBinding("c-1")).toEqual({ vendor: "claude", mode: "pty", model: "opus" });
    const history = await store.bindingHistory("c-1");
    expect(history.map((row) => [row.mode, row.endedAt])).toEqual([["sdk", "T2"], ["pty", null]]);
    expect(history.filter((row) => row.endedAt === null)).toHaveLength(1);
  });

  it("round-trips the whole binding, including the MCP name set", async () => {
    const { store } = tempStore();
    await store.createConversation({ id: "c-1", at: "T0" });
    const binding = { vendor: "claude" as const, mode: "sdk" as const, model: "opus", endpoint: "https://p.test", mcp: ["a", "b"] };
    await store.openBinding("c-1", binding, "T1");
    expect(await store.liveBinding("c-1")).toEqual(binding);
  });

  it("round-trips a pty binding's terminal size (§7.3)", async () => {
    const { store } = tempStore();
    await store.createConversation({ id: "c-1", at: "T0" });
    const binding = { vendor: "claude" as const, mode: "pty" as const, cols: 120, rows: 40 };
    await store.openBinding("c-1", binding, "T1");
    expect(await store.liveBinding("c-1")).toEqual(binding);
  });

  it("adds the size columns to a database written by the previous schema", async () => {
    // The actual P1 shape, created here rather than by the current store: `CREATE TABLE IF NOT EXISTS`
    // does nothing to a file that already exists, so without MIGRATIONS a P1 `cadre.db` keeps the old
    // columns and every openBinding fails with `no such column: term_cols`. A test that builds the
    // database through *this* store never has the old shape to migrate.
    const dir = mkdtempSync(join(tmpdir(), "cadre-conv-"));
    dirs.push(dir);
    const path = join(dir, "cadre.db");
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
      DatabaseSync: new (path: string) => { exec(sql: string): void; close(): void };
    };
    const legacy = new DatabaseSync(path);
    legacy.exec(`
      CREATE TABLE conversation (id TEXT PRIMARY KEY, project_id TEXT, title TEXT, cwd TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE binding (conversation_id TEXT NOT NULL, vendor TEXT NOT NULL, mode TEXT NOT NULL,
        model TEXT, endpoint TEXT, mcp TEXT, started_at TEXT NOT NULL, ended_at TEXT);
      INSERT INTO binding VALUES ('c-1', 'claude', 'sdk', NULL, NULL, NULL, 'T1', 'T2');
    `);
    legacy.close();

    const store = new SqliteConversationStore(path);
    stores.push(store);
    await store.createConversation({ id: "c-1", at: "T0" });
    await store.openBinding("c-1", { vendor: "claude", mode: "pty", cols: 100, rows: 30 }, "T3");
    expect(await store.liveBinding("c-1")).toMatchObject({ cols: 100, rows: 30 });
    // The pre-existing row survives, and reads back with no size rather than failing.
    const history = await store.bindingHistory("c-1");
    expect(history.map((row) => row.mode)).toEqual(["sdk", "pty"]);
    expect(history[0]?.cols).toBeUndefined();
  });

  it("re-running the migration on an already-migrated database is not an error", async () => {
    const { store, path } = tempStore();
    await store.createConversation({ id: "c-1", at: "T0" });
    await store.openBinding("c-1", { vendor: "claude", mode: "pty", cols: 80, rows: 24 }, "T1");
    await store.close();
    const reopened = new SqliteConversationStore(path);
    stores.push(reopened);
    expect(await reopened.liveBinding("c-1")).toMatchObject({ cols: 80, rows: 24 });
  });

  it("records and forgets the PTY processes the daemon owns (§2.2 live_session)", async () => {
    const { store } = tempStore();
    await store.recordLiveSession({ nativeSessionId: "n-1", pid: 4242, cwd: "/work", startedAt: "T1" });
    await store.recordLiveSession({ nativeSessionId: "n-2", pid: 4243, cwd: "/other", startedAt: "T2" });
    expect(await store.liveSessions()).toEqual([
      { nativeSessionId: "n-1", pid: 4242, cwd: "/work", startedAt: "T1" },
      { nativeSessionId: "n-2", pid: 4243, cwd: "/other", startedAt: "T2" },
    ]);
    // Re-recording the same session updates rather than duplicating: a rebind relaunches the PTY.
    await store.recordLiveSession({ nativeSessionId: "n-1", pid: 5555, cwd: "/work", startedAt: "T3" });
    expect((await store.liveSessions()).find((row) => row.nativeSessionId === "n-1")?.pid).toBe(5555);
    await store.clearLiveSession("n-1");
    expect((await store.liveSessions()).map((row) => row.nativeSessionId)).toEqual(["n-2"]);
  });

  it("reports no live binding once it is closed", async () => {
    const { store } = tempStore();
    await store.createConversation({ id: "c-1", at: "T0" });
    await store.openBinding("c-1", { vendor: "claude", mode: "sdk" }, "T1");
    await store.closeBinding("c-1", "T2");
    expect(await store.liveBinding("c-1")).toBeNull();
  });

  it("keeps conversations independent", async () => {
    const { store } = tempStore();
    await store.createConversation({ id: "c-1", at: "T0" });
    await store.createConversation({ id: "c-2", at: "T0" });
    await store.openBinding("c-1", { vendor: "claude", mode: "sdk" }, "T1");
    await store.openBinding("c-2", { vendor: "codex", mode: "sdk" }, "T1");
    expect((await store.liveBinding("c-1"))?.vendor).toBe("claude");
    expect((await store.liveBinding("c-2"))?.vendor).toBe("codex");
  });

  it("dedups artifacts by native session id, so rediscovery is idempotent", async () => {
    const { store } = tempStore();
    await store.createConversation({ id: "c-1", at: "T0" });
    const artifact = {
      conversationId: "c-1", vendor: "claude" as const, nativeSessionId: "n-1",
      machineId: "m", path: "/one.jsonl", owned: true,
    };
    await store.recordArtifact(artifact);
    await store.recordArtifact({ ...artifact, path: "/two.jsonl" });
    const rows = await store.artifactsFor("c-1");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.path).toBe("/two.jsonl");
    expect(await store.conversationForNativeId("n-1")).toBe("c-1");
    expect(await store.conversationForNativeId("nope")).toBeNull();
  });

  it("namespaces artifact ids by vendor, so two vendors' ids cannot collide", async () => {
    const { store } = tempStore();
    await store.createConversation({ id: "c-1", at: "T0" });
    await store.recordArtifact({
      conversationId: "c-1", vendor: "claude", nativeSessionId: "same", machineId: "m",
      path: "/claude.jsonl", owned: true,
    });
    await store.recordArtifact({
      conversationId: "c-1", vendor: "codex", nativeSessionId: "same", machineId: "m",
      path: "/codex.jsonl", owned: true,
    });
    expect((await store.artifactsFor("c-1")).map((row) => [row.vendor, row.path]).sort())
      .toEqual([["claude", "/claude.jsonl"], ["codex", "/codex.jsonl"]]);
  });

  it("records the conversation's cwd, which every resume path needs", async () => {
    const { store } = tempStore();
    await store.createConversation({ id: "c-1", cwd: "C:/work/repo", at: "T0" });
    expect((await store.getConversation("c-1"))?.cwd).toBe("C:/work/repo");
  });

  it("preserves owned=false, so CADRE never GCs or copies a human's own files", async () => {
    const { store } = tempStore();
    await store.createConversation({ id: "c-1", at: "T0" });
    await store.recordArtifact({
      conversationId: "c-1", vendor: "codex", nativeSessionId: "n-2", machineId: "m",
      path: "/mirror.jsonl", owned: false,
    });
    expect((await store.artifactsFor("c-1"))[0]!.owned).toBe(false);
  });

  it("survives being reopened — the point of persisting at all", async () => {
    const { store, path } = tempStore();
    await store.createConversation({ id: "c-1", projectId: "p-1", at: "T0" });
    await store.openBinding("c-1", { vendor: "claude", mode: "sdk", model: "opus" }, "T1");
    await store.close();

    const reopened = new SqliteConversationStore(path);
    stores.push(reopened);
    expect(await reopened.getConversation("c-1")).toMatchObject({ id: "c-1", projectId: "p-1" });
    expect(await reopened.liveBinding("c-1")).toEqual({ vendor: "claude", mode: "sdk", model: "opus" });
  });

  it("reopens lazily after close, so a stop/start cycle needs no new instance", async () => {
    const { store } = tempStore();
    await store.createConversation({ id: "c-1", at: "T0" });
    await store.close();
    await store.createConversation({ id: "c-2", at: "T0" });
    expect(await store.getConversation("c-1")).not.toBeNull();
    expect(await store.getConversation("c-2")).not.toBeNull();
  });
});
