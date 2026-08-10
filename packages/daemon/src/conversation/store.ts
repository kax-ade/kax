import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { BindingSpec, SessionMode, Vendor } from "@cadre/protocol";

/**
 * One vendor transcript belonging to a conversation.
 *
 * `nativeSessionId` is the dedup key (§3.3 "Identity"): resuming in place keeps it stable, so
 * rediscovery is idempotent and rescanning cannot mint a second conversation for one thread.
 * `owned` is the guard that stops CADRE copying or GC'ing a human's own files (§2.2).
 */
export interface ArtifactRecord {
  conversationId: string;
  vendor: Vendor;
  nativeSessionId: string;
  machineId: string;
  /** Where the vendor keeps it. Never relocated — the anti-lock-in property of §2.2. */
  path: string;
  projectKey?: string;
  /** Set for subagent transcripts, which live beside the main one (§8.7). */
  subpath?: string;
  seqFrom?: number;
  seqTo?: number;
  owned: boolean;
}

/** One row of the lineage that lets a conversation span vendors (§2.2). */
export interface BindingRecord extends BindingSpec {
  conversationId: string;
  startedAt: string;
  endedAt: string | null;
}

export interface ConversationRecord {
  id: string;
  projectId?: string;
  title?: string;
  cwd?: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * The durable half of the split (§2.2).
 *
 * Async even though the only implementation is synchronous SQLite: the sqlite module is loaded
 * lazily (see {@link SqliteConversationStore}), and a store that has to await an import cannot
 * pretend to be synchronous.
 */
export interface ConversationStore {
  createConversation(record: { id: string; projectId?: string; title?: string; cwd?: string; at: string }): Promise<void>;
  getConversation(id: string): Promise<ConversationRecord | null>;
  recordArtifact(artifact: ArtifactRecord): Promise<void>;
  artifactsFor(conversationId: string): Promise<ArtifactRecord[]>;
  /** The conversation owning this vendor transcript, or null. Idempotent rediscovery (§3.3). */
  conversationForNativeId(nativeSessionId: string): Promise<string | null>;
  /**
   * End the live binding, if any, and open a new one — **in one transaction**.
   *
   * Atomicity is invariant I1: two live bindings mean two processes with the same `--session-id`
   * writing the same transcript in the same cwd, which is corruption rather than a tunable race.
   */
  openBinding(conversationId: string, binding: BindingSpec, at: string): Promise<void>;
  closeBinding(conversationId: string, at: string): Promise<void>;
  liveBinding(conversationId: string): Promise<BindingSpec | null>;
  bindingHistory(conversationId: string): Promise<BindingRecord[]>;
  close(): Promise<void>;
  /**
   * PTY-backed processes this daemon owns (§2.2's `live_session`).
   *
   * **Optional on the interface**, unlike everything above it. The conversation/binding rows are what
   * the split *is* — a store that cannot hold them is not a store — whereas this table answers a
   * question only a daemon that launches processes has, and P1 shipped several in-memory stores (in
   * tests, and in anything embedding the manager) that have no business growing a process table to
   * stay valid. A caller that has one records; one that does not, does not.
   */
  recordLiveSession?(record: LiveSessionRecord): Promise<void>;
  clearLiveSession?(nativeSessionId: string): Promise<void>;
  liveSessions?(): Promise<LiveSessionRecord[]>;
}

/** One PTY-backed process, keyed by the vendor session it is executing. */
export interface LiveSessionRecord {
  nativeSessionId: string;
  pid: number;
  cwd: string;
  startedAt: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS conversation (
  id TEXT PRIMARY KEY,
  project_id TEXT,
  title TEXT,
  -- Not in the design's literal schema (§2.2), and the schema cannot do its job without it: every
  -- resume path -- native --resume, transcript restore, project association -- needs the working
  -- directory, and no other table carries it (artifact.path is the transcript, not the cwd).
  cwd TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS artifact (
  conversation_id TEXT NOT NULL,
  vendor TEXT NOT NULL,
  -- (vendor, native_session_id) rather than the design's bare UNIQUE on the id: the id namespaces
  -- are the vendors' own — Claude UUIDs, Codex ULIDs — and nothing guarantees they never collide.
  -- A collision under the bare constraint would silently rewrite one vendor's artifact row with
  -- another's path.
  native_session_id TEXT NOT NULL,
  project_key TEXT,
  subpath TEXT,
  machine_id TEXT NOT NULL,
  path TEXT NOT NULL,
  seq_from INTEGER,
  seq_to INTEGER,
  owned INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS artifact_native_id ON artifact (vendor, native_session_id);
CREATE INDEX IF NOT EXISTS artifact_by_conversation ON artifact (conversation_id);
CREATE TABLE IF NOT EXISTS binding (
  conversation_id TEXT NOT NULL,
  vendor TEXT NOT NULL,
  mode TEXT NOT NULL,
  model TEXT,
  endpoint TEXT,
  mcp TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT
);
-- Terminal size (§7.3) is added by MIGRATIONS below as term_cols / term_rows -- not here, because
-- CREATE TABLE IF NOT EXISTS does nothing to a database that already exists, so a P1 cadre.db would
-- keep the old shape and every INSERT would fail with "no such column". Named term_* because ROWS is
-- a SQL keyword (window-frame syntax) and a bare column of that name is a trap for the next query.
-- Invariant I1, as a database constraint rather than a code convention: at most one row per
-- conversation may have ended_at IS NULL.
CREATE UNIQUE INDEX IF NOT EXISTS binding_one_live
  ON binding (conversation_id) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS binding_by_conversation ON binding (conversation_id, started_at);
-- §2.2 specifies this "from the SessionStart hook"; §3.3 then measures that
-- ~/.claude/sessions/<pid>.json is already an accurate live registry and the hook is unnecessary
-- for liveness. P2 fills it from the other side: a PTY this daemon launched appears in no vendor
-- registry, so its liveness is CADRE's own to record.
CREATE TABLE IF NOT EXISTS live_session (
  native_session_id TEXT PRIMARY KEY,
  pid INTEGER NOT NULL,
  cwd TEXT NOT NULL,
  started_at TEXT NOT NULL
);
`;

/**
 * Additive column migrations, applied after {@link SCHEMA} and each ignored when it has already run.
 *
 * SQLite has no `ADD COLUMN IF NOT EXISTS`, and it raises a plain error for a duplicate column, so
 * "try it and swallow the failure" *is* the idempotent form. Kept to additive changes only: anything
 * that rewrites data needs a version counter, and nothing here does yet.
 */
const MIGRATIONS = [
  "ALTER TABLE binding ADD COLUMN term_cols INTEGER",
  "ALTER TABLE binding ADD COLUMN term_rows INTEGER",
];

/** SQLite's own wording for a column that is already there — the one failure a rerun may ignore. */
function isDuplicateColumn(err: unknown): boolean {
  return err instanceof Error && /duplicate column/i.test(err.message);
}

/**
 * `node:sqlite`, loaded through `createRequire` rather than `import`.
 *
 * This is not superstition, and it is not about CJS. Node's `module.builtinModules` **omits**
 * `sqlite` (it is one of the modules reachable only through the `node:` prefix), so every tool that
 * decides "is this a builtin?" from that list concludes it is not — and then strips the prefix and
 * looks for a package called `sqlite`. Both bundlers in this repo do exactly that:
 *
 * - tsup/esbuild rewrites a literal `import("node:sqlite")` to `import("sqlite")` in `dist/`;
 * - Vitest inlines linked workspace packages, so Vite rewrites the same import again *at test time*,
 *   failing with `Failed to load url sqlite`.
 *
 * Assembling the specifier at runtime defeats the first but not the second, because Vite rewrites
 * every dynamic import in a module it transforms. A `require` call is a plain function call with a
 * string argument, which neither tool touches. See `daemon.sqlite.test.ts`.
 */
function loadSqlite(): { DatabaseSync: new (path: string) => SqliteDb } {
  return createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: new (path: string) => SqliteDb };
}

type SqliteDb = {
  exec(sql: string): void;
  prepare(sql: string): { run(...params: unknown[]): unknown; all(...params: unknown[]): unknown[]; get(...params: unknown[]): unknown };
  close(): void;
};

/**
 * SQLite under `~/.cadre/`, via `node:sqlite` — in-core, so no native dependency, and the same file
 * a future Rust daemon reads through `rusqlite` with no migration (§1.2, §2.2).
 *
 * **Opened lazily**, for two reasons. `node:sqlite` is only unflagged from Node 24 on, and this repo
 * supports Node 22 — so a daemon that never persists anything must not fail to boot on a runtime
 * without it. And a store constructed by a test harness that then writes nothing should not leave a
 * database file behind in a real home directory.
 *
 * Holds paths and ids, never transcript content (§2.2).
 */
export class SqliteConversationStore implements ConversationStore {
  private db: SqliteDb | undefined;
  private opening: Promise<SqliteDb> | undefined;

  constructor(private readonly path = join(homedir(), ".cadre", "cadre.db")) {}

  private async open(): Promise<SqliteDb> {
    if (this.db !== undefined) return this.db;
    this.opening ??= (async () => {
      const { DatabaseSync } = loadSqlite();
      if (this.path !== ":memory:") mkdirSync(dirname(this.path), { recursive: true });
      const db = new DatabaseSync(this.path);
      db.exec(SCHEMA);
      for (const migration of MIGRATIONS) {
        try {
          db.exec(migration);
        } catch (err) {
          // Only "already applied" is tolerable. Swallowing everything would let a locked, corrupt or
          // permission-denied database open successfully and then fail on the first binding write,
          // with the error surfacing somewhere that cannot explain it.
          if (!isDuplicateColumn(err)) throw err;
        }
      }
      this.db = db;
      return db;
    })();
    // A failed first open must not poison every later call: drop the rejected promise so the next
    // one retries. (A transient EACCES or a missing directory is exactly this case.)
    this.opening.catch(() => { this.opening = undefined; });
    return this.opening;
  }

  async createConversation(record: { id: string; projectId?: string; title?: string; cwd?: string; at: string }): Promise<void> {
    const db = await this.open();
    db.prepare(
      `INSERT INTO conversation (id, project_id, title, cwd, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at`,
    ).run(record.id, record.projectId ?? null, record.title ?? null, record.cwd ?? null, record.at, record.at);
  }

  async getConversation(id: string): Promise<ConversationRecord | null> {
    const db = await this.open();
    const row = db.prepare(`SELECT * FROM conversation WHERE id = ?`).get(id) as
      | { id: string; project_id: string | null; title: string | null; cwd: string | null; created_at: string; updated_at: string }
      | undefined;
    if (row === undefined) return null;
    return {
      id: row.id,
      ...(row.project_id === null ? {} : { projectId: row.project_id }),
      ...(row.title === null ? {} : { title: row.title }),
      ...(row.cwd === null ? {} : { cwd: row.cwd }),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  async recordArtifact(artifact: ArtifactRecord): Promise<void> {
    const db = await this.open();
    // `native_session_id` is UNIQUE, so rediscovery of the same transcript updates rather than
    // duplicating — the idempotency §2.2 asks the constraint to provide.
    db.prepare(
      `INSERT INTO artifact (conversation_id, vendor, native_session_id, project_key, subpath, machine_id, path, seq_from, seq_to, owned)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(vendor, native_session_id) DO UPDATE SET
         conversation_id = excluded.conversation_id, path = excluded.path,
         project_key = excluded.project_key, subpath = excluded.subpath,
         machine_id = excluded.machine_id,
         seq_from = excluded.seq_from, seq_to = excluded.seq_to, owned = excluded.owned`,
    ).run(
      artifact.conversationId, artifact.vendor, artifact.nativeSessionId,
      artifact.projectKey ?? null, artifact.subpath ?? null, artifact.machineId, artifact.path,
      artifact.seqFrom ?? null, artifact.seqTo ?? null, artifact.owned ? 1 : 0,
    );
  }

  async artifactsFor(conversationId: string): Promise<ArtifactRecord[]> {
    const db = await this.open();
    const rows = db.prepare(`SELECT * FROM artifact WHERE conversation_id = ?`).all(conversationId) as {
      conversation_id: string; vendor: string; native_session_id: string; project_key: string | null;
      subpath: string | null; machine_id: string; path: string; seq_from: number | null;
      seq_to: number | null; owned: number;
    }[];
    return rows.map((row) => ({
      conversationId: row.conversation_id,
      vendor: row.vendor as Vendor,
      nativeSessionId: row.native_session_id,
      machineId: row.machine_id,
      path: row.path,
      ...(row.project_key === null ? {} : { projectKey: row.project_key }),
      ...(row.subpath === null ? {} : { subpath: row.subpath }),
      ...(row.seq_from === null ? {} : { seqFrom: row.seq_from }),
      ...(row.seq_to === null ? {} : { seqTo: row.seq_to }),
      owned: row.owned !== 0,
    }));
  }

  async conversationForNativeId(nativeSessionId: string): Promise<string | null> {
    const db = await this.open();
    const row = db.prepare(`SELECT conversation_id FROM artifact WHERE native_session_id = ?`).get(nativeSessionId) as
      | { conversation_id: string }
      | undefined;
    return row?.conversation_id ?? null;
  }

  async openBinding(conversationId: string, binding: BindingSpec, at: string): Promise<void> {
    const db = await this.open();
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(`UPDATE binding SET ended_at = ? WHERE conversation_id = ? AND ended_at IS NULL`).run(at, conversationId);
      db.prepare(
        `INSERT INTO binding (conversation_id, vendor, mode, model, endpoint, mcp, term_cols, term_rows, started_at, ended_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      ).run(
        conversationId, binding.vendor, binding.mode, binding.model ?? null,
        binding.endpoint ?? null, binding.mcp === undefined ? null : JSON.stringify(binding.mcp),
        binding.cols ?? null, binding.rows ?? null, at,
      );
      db.prepare(`UPDATE conversation SET updated_at = ? WHERE id = ?`).run(at, conversationId);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }

  async closeBinding(conversationId: string, at: string): Promise<void> {
    const db = await this.open();
    db.prepare(`UPDATE binding SET ended_at = ? WHERE conversation_id = ? AND ended_at IS NULL`).run(at, conversationId);
  }

  async liveBinding(conversationId: string): Promise<BindingSpec | null> {
    const rows = await this.bindingHistory(conversationId);
    const live = rows.find((row) => row.endedAt === null);
    if (live === undefined) return null;
    const { conversationId: _c, startedAt: _s, endedAt: _e, ...spec } = live;
    return spec;
  }

  async bindingHistory(conversationId: string): Promise<BindingRecord[]> {
    const db = await this.open();
    const rows = db.prepare(
      `SELECT * FROM binding WHERE conversation_id = ? ORDER BY started_at, rowid`,
    ).all(conversationId) as {
      conversation_id: string; vendor: string; mode: string; model: string | null;
      endpoint: string | null; mcp: string | null; term_cols: number | null; term_rows: number | null;
      started_at: string; ended_at: string | null;
    }[];
    return rows.map((row) => ({
      conversationId: row.conversation_id,
      vendor: row.vendor as Vendor,
      mode: row.mode as SessionMode,
      ...(row.model === null ? {} : { model: row.model }),
      ...(row.endpoint === null ? {} : { endpoint: row.endpoint }),
      ...(row.mcp === null ? {} : { mcp: JSON.parse(row.mcp) as string[] }),
      ...(row.term_cols === null || row.term_cols === undefined ? {} : { cols: row.term_cols }),
      ...(row.term_rows === null || row.term_rows === undefined ? {} : { rows: row.term_rows }),
      startedAt: row.started_at,
      endedAt: row.ended_at,
    }));
  }

  /** §2.2's `live_session`: the PTY-backed processes this daemon owns. */
  async recordLiveSession(record: LiveSessionRecord): Promise<void> {
    const db = await this.open();
    db.prepare(
      `INSERT INTO live_session (native_session_id, pid, cwd, started_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(native_session_id) DO UPDATE SET
         pid = excluded.pid, cwd = excluded.cwd, started_at = excluded.started_at`,
    ).run(record.nativeSessionId, record.pid, record.cwd, record.startedAt);
  }

  async clearLiveSession(nativeSessionId: string): Promise<void> {
    const db = await this.open();
    db.prepare(`DELETE FROM live_session WHERE native_session_id = ?`).run(nativeSessionId);
  }

  async liveSessions(): Promise<LiveSessionRecord[]> {
    const db = await this.open();
    const rows = db.prepare(`SELECT * FROM live_session ORDER BY started_at`).all() as {
      native_session_id: string; pid: number; cwd: string; started_at: string;
    }[];
    return rows.map((row) => ({
      nativeSessionId: row.native_session_id,
      pid: row.pid,
      cwd: row.cwd,
      startedAt: row.started_at,
    }));
  }

  async close(): Promise<void> {
    // Awaited, not ignored: closing while an open is in flight would leave the freshly created
    // handle owned by nobody, and on Windows an unclosed handle makes the state directory
    // undeletable — a leak that surfaces as an unrelated failure somewhere else.
    const opening = this.opening;
    if (opening !== undefined) await opening.catch(() => undefined);
    const db = this.db;
    this.db = undefined;
    this.opening = undefined;
    db?.close();
  }
}
