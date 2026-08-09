/**
 * The `FileSystem` seam, served by the daemon — for **every** machine, including this one (D1).
 *
 * There is no local fast path. The measured cost of losing one is ~74 µs per `stat` and ~6 ms per
 * 10 MiB (decisions doc §2.1); what it buys is that the machine that owns the files is also the
 * one that decides who may see them, which is the only place that decision can live once someone
 * else is driving this machine. It also lets the Tauri filesystem capability shrink to the theme
 * directory, because the webview no longer reads disk at all.
 *
 * ## The stat that came with the listing
 *
 * `fs.listDir` returns `size`/`mtime` per entry, and this seam **keeps them**: a `stat` of a path
 * that was just listed is answered from that listing instead of costing a round trip. Without it
 * the Explorer's one `readDir` becomes one `readDir` plus N `stat`s - the N+1 that turns 26 µs into
 * a complaint (§2.2, condition 2).
 *
 * The cache is deliberately short-lived and deliberately *not* authoritative:
 *
 * - entries expire after {@link DaemonFileSystemOptions.statTtlMs} (default 5 s);
 * - **every mutation through this seam empties it**, not just the path it touched;
 * - a read refreshes the entry it read, so the file being edited always has a current mtime;
 * - it is bounded ({@link MAX_CACHE_ENTRIES}), because a TTL checked only on lookup is not a bound:
 *   browsing a large tree inserts a key per file and nothing ever removes one;
 * - a **refusal empties it**, so metadata cannot outlive the access that produced it.
 *
 * Emptying it wholesale is the point rather than laziness. A targeted invalidation has to be right
 * about the path *and* everything the path implies - the parent directory's own mtime, a renamed
 * subtree, and on Windows a differently-cased spelling of the same file, which is a second key for
 * one entry and so a stale answer a targeted drop would leave behind. Refilling costs a handful of
 * pipelined stats; being wrong costs a conflict check that does not fire.
 *
 * ## What a cached stat may not decide
 *
 * VS Code builds a file's etag from `mtime + size` and compares it before overwriting, so a stale
 * stat is not merely a stale number - it is a conflict check that answers "unchanged" about a file
 * another process has changed. The seam cannot tell that comparison apart from the Explorer's
 * per-child stat (both arrive as `stat()`), so it does not try to: instead **a write re-stats the
 * path it is about to overwrite** whenever the cache has spoken for it, and refuses when the file
 * on disk no longer matches what was served. The write is what the stale answer would have
 * destroyed, and one extra `stat` per write is the price of not destroying it (~0.5 ms on the
 * loopback measurement in `e2e.test.ts`, against a `stat` per *entry* if the cache went away).
 *
 * What remains is an external write inside the TTL that nothing writes over: the tree keeps showing
 * the old size until something re-lists it. That is bounded by a property the provider already
 * documents - there is no watcher, so the tree does not reflect external writes at all.
 */

import type { DaemonFsClient, FsRequestOptions } from "./daemonClient.js";
import { normalize } from "./sandbox.js";
import type { DirEntry, FileStat, FileSystem } from "./types.js";
import { FsRequestError } from "./types.js";

export interface DaemonFileSystemOptions {
  /** How long a listing-derived stat may answer a `stat`. 0 disables the fold-through. */
  statTtlMs?: number;
  /** Injectable clock, so a test can age the cache without waiting. */
  now?: () => number;
}

/** The seam widened with the cancellation the protocol supports. Optional everywhere: an
 *  in-memory fixture is still a `FileSystem`. */
export interface CancellableFileSystem extends FileSystem {
  readDir(path: string, opts?: FsRequestOptions): Promise<DirEntry[]>;
  readFile(path: string, opts?: FsRequestOptions): Promise<string>;
  readFileBytes(path: string, opts?: FsRequestOptions): Promise<Uint8Array>;
  stat(path: string, opts?: FsRequestOptions): Promise<FileStat>;
}

interface CachedStat {
  stat: FileStat;
  at: number;
}

const DEFAULT_STAT_TTL_MS = 5_000;

/**
 * The most paths the cache may hold at once.
 *
 * 2000 is `FsManager`'s own per-listing ceiling, so one full directory still folds through whole.
 * Beyond it the oldest entry goes: a bounded cache that occasionally re-asks is a cache, while an
 * unbounded one is a leak that happens to answer questions.
 */
const MAX_CACHE_ENTRIES = 2000;

export function createDaemonFileSystem(
  client: DaemonFsClient,
  machineId: string,
  options: DaemonFileSystemOptions = {},
): CancellableFileSystem {
  const ttl = options.statTtlMs ?? DEFAULT_STAT_TTL_MS;
  const now = options.now ?? (() => Date.now());
  const cache = new Map<string, CachedStat>();
  /**
   * Bumped by every invalidation, and captured by every request *before* it is sent.
   *
   * A listing that started before a mutation lands after it, and storing its entries then refills
   * the cache with the metadata the mutation invalidated - a `finally { forget() }` cannot reach
   * forward in time. A result whose generation is no longer current describes a filesystem that no
   * longer exists, so it is used by its own caller and not written down.
   */
  let generation = 0;

  function remember(path: string, stat: FileStat, at = generation): void {
    if (ttl <= 0 || at !== generation) return;
    const key = normalize(path);
    // Keep a `ctime` an earlier stat supplied: a read knows the size and the mtime of what it just
    // read, but nothing about when the file was created, and dropping it would report 0.
    const previous = cache.get(key)?.stat;
    const ctime = stat.ctime ?? previous?.ctime;
    cache.delete(key); // re-insert, so the eviction order below is by *write*, not by first sight
    evictIfFull();
    cache.set(key, { stat: ctime === undefined ? stat : { ...stat, ctime }, at: now() });
  }

  /** Make room: expired entries first, then the least recently written. */
  function evictIfFull(): void {
    if (cache.size < MAX_CACHE_ENTRIES) return;
    const cutoff = now() - ttl;
    for (const [key, entry] of cache) if (entry.at < cutoff) cache.delete(key);
    while (cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next();
      if (oldest.done) return;
      cache.delete(oldest.value);
    }
  }

  /** A mutation invalidates everything. See the note at the top of this file. */
  function forget(): void {
    generation += 1;
    cache.clear();
  }

  function cached(path: string): FileStat | undefined {
    if (ttl <= 0) return undefined;
    const key = normalize(path);
    const hit = cache.get(key);
    if (!hit) return undefined;
    if (now() - hit.at > ttl) {
      cache.delete(key);
      return undefined;
    }
    return hit.stat;
  }

  /**
   * Run a daemon request, and drop the cache if it comes back refused.
   *
   * Revocation is enforced per request, which a cache hit never makes: a viewer who loses access to
   * a root keeps being told the sizes and mtimes of everything it listed a moment ago. Binding each
   * entry to the grant that produced it would mean the seam tracking grants, which live on the
   * daemon and are re-read per request there *because* they change; the proportionate answer for
   * metadata this short-lived is that the first refusal empties it, and the TTL bounds the case
   * where nothing is asked at all.
   */
  async function ask<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (err) {
      if (err instanceof FsRequestError && err.isDenial) forget();
      throw err;
    }
  }

  /**
   * The pre-write conflict check: a write may not rest on a stat this cache answered.
   *
   * Only runs when the cache holds an entry for the path - that is exactly the set of writes whose
   * caller may have decided "unchanged" without asking the daemon. The comparison is the same
   * `mtime + size` pair VS Code builds its etag from, so what it detects is what the etag was meant
   * to detect: someone else changed the file while our answer said otherwise.
   *
   * A path that is *gone* counts as changed. The caller believed it was overwriting a file, and it
   * believed that because of a stat served from here.
   */
  async function refuseIfChanged(path: string): Promise<void> {
    const expected = cached(path);
    if (!expected) return;
    let actual: FileStat | undefined;
    try {
      actual = await ask(() => client.stat(machineId, path));
    } catch (err) {
      if (err instanceof FsRequestError && err.code === "ENOENT") actual = undefined;
      else throw err;
    }
    if (actual && actual.isDir === expected.isDir && actual.size === expected.size && sameTime(actual, expected)) {
      return;
    }
    throw new FsRequestError(
      `EBUSY: '${path}' changed on disk since it was last read; refusing to overwrite it`,
      { code: "EBUSY", path },
    );
  }

  const decoder = new TextDecoder("utf-8", { fatal: true });
  const encoder = new TextEncoder();

  return {
    async readDir(path, opts = {}) {
      // `stat: true` is the daemon's default, and it is the whole point: one round trip carries the
      // names *and* the sizes the Explorer would otherwise ask for one at a time.
      const at = generation;
      const result = await ask(() => client.listDir(machineId, path, { ...opts, stat: true }));
      const entries: DirEntry[] = result.entries.map((entry) => ({
        name: entry.name,
        path: entry.path,
        isDir: entry.isDir,
        ...(entry.size === undefined ? {} : { size: entry.size }),
        ...(entry.mtime === undefined ? {} : { mtime: entry.mtime }),
      }));
      for (const entry of entries) {
        if (entry.size === undefined) continue; // the daemon's per-entry stat failed; do not invent one
        remember(entry.path, {
          size: entry.size,
          isDir: entry.isDir,
          ...(entry.mtime === undefined ? {} : { mtime: entry.mtime }),
        }, at);
      }
      return entries;
    },

    async stat(path, opts = {}) {
      const hit = cached(path);
      if (hit) return hit;
      const at = generation;
      const stat = await ask(() => client.stat(machineId, path, opts));
      const value: FileStat = {
        size: stat.size,
        isDir: stat.isDir,
        ...(stat.mtime === undefined ? {} : { mtime: stat.mtime }),
        ...(stat.ctime === undefined ? {} : { ctime: stat.ctime }),
      };
      remember(path, value, at);
      return value;
    },

    /**
     * The bytes, undecoded.
     *
     * The decode in `readFile` below was never the round trip - the wire already carries bytes -
     * so this is the same request with the lossy step removed, not a second one. It exists because
     * a markdown preview has to draw a PNG, and `readFile`'s `EILSEQ` is a deliberate refusal
     * rather than a limit of the protocol.
     */
    async readFileBytes(path, opts: FsRequestOptions = {}) {
      const at = generation;
      const { bytes, mtime } = await ask(() => client.readFile(machineId, path, opts));
      remember(path, {
        size: bytes.byteLength,
        isDir: false,
        ...(mtime === undefined ? {} : { mtime }),
      }, at);
      return bytes;
    },

    async readFile(path, opts = {}) {
      const at = generation;
      const { bytes, mtime } = await ask(() => client.readFile(machineId, path, opts));
      let text: string;
      try {
        text = decoder.decode(bytes);
      } catch {
        // The seam is string-based (the provider is text-only), so a non-UTF-8 file cannot be
        // represented. Failing beats handing back mojibake that would be saved over the original.
        throw new FsRequestError(
          `EILSEQ: '${path}' is not valid UTF-8 and this filesystem is text-only`,
          { code: "EILSEQ", path },
        );
      }
      remember(path, {
        size: bytes.byteLength,
        isDir: false,
        ...(mtime === undefined ? {} : { mtime }),
      }, at);
      return text;
    },

    // `finally`, not "on success": a mutation that reports a failure may still have changed the
    // filesystem - a partially applied recursive delete, a write refused after the bytes landed -
    // and a cache that survives that is a cache describing a file that no longer exists.
    async writeFile(path, contents) {
      const bytes = encoder.encode(contents);
      try {
        await refuseIfChanged(path);
        await client.writeFile(machineId, path, bytes);
      } finally {
        forget();
      }
    },

    async mkdir(path) {
      try {
        await client.mkdir(machineId, path, { recursive: true });
      } finally {
        forget();
      }
    },

    async delete(path, opts) {
      try {
        await client.delete(machineId, path, { recursive: opts.recursive });
      } finally {
        forget();
      }
    },

    async rename(from, to, opts) {
      try {
        await client.rename(machineId, from, to, { overwrite: opts.overwrite });
      } finally {
        forget();
      }
    },
  };
}

/**
 * Whether two stats agree on mtime.
 *
 * "Agree" allows one of them not to have it: a listing whose per-entry stat partly failed reports a
 * size and no mtime, and treating that as a disagreement would refuse every write to such a file.
 * The size comparison still stands, which is the same half of the etag VS Code would have left.
 */
function sameTime(a: FileStat, b: FileStat): boolean {
  return a.mtime === undefined || b.mtime === undefined || a.mtime === b.mtime;
}
