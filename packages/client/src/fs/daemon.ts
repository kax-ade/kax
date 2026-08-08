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
 * - a read refreshes the entry it read, so the file being edited always has a current mtime.
 *
 * Emptying it wholesale is the point rather than laziness. A targeted invalidation has to be right
 * about the path *and* everything the path implies - the parent directory's own mtime, a renamed
 * subtree, and on Windows a differently-cased spelling of the same file, which is a second key for
 * one entry and so a stale answer a targeted drop would leave behind. Refilling costs a handful of
 * pipelined stats; being wrong costs a conflict check that does not fire.
 *
 * What it can still be wrong about is an **external** write inside the TTL. That is bounded by a
 * property the provider already documents: there is no watcher, so the tree does not reflect
 * external writes at all until something re-lists it.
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
  stat(path: string, opts?: FsRequestOptions): Promise<FileStat>;
}

interface CachedStat {
  stat: FileStat;
  at: number;
}

const DEFAULT_STAT_TTL_MS = 5_000;

export function createDaemonFileSystem(
  client: DaemonFsClient,
  machineId: string,
  options: DaemonFileSystemOptions = {},
): CancellableFileSystem {
  const ttl = options.statTtlMs ?? DEFAULT_STAT_TTL_MS;
  const now = options.now ?? (() => Date.now());
  const cache = new Map<string, CachedStat>();

  function remember(path: string, stat: FileStat): void {
    if (ttl <= 0) return;
    const key = normalize(path);
    // Keep a `ctime` an earlier stat supplied: a read knows the size and the mtime of what it just
    // read, but nothing about when the file was created, and dropping it would report 0.
    const previous = cache.get(key)?.stat;
    const ctime = stat.ctime ?? previous?.ctime;
    cache.set(key, { stat: ctime === undefined ? stat : { ...stat, ctime }, at: now() });
  }

  /** A mutation invalidates everything. See the note at the top of this file. */
  function forget(): void {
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

  const decoder = new TextDecoder("utf-8", { fatal: true });
  const encoder = new TextEncoder();

  return {
    async readDir(path, opts = {}) {
      // `stat: true` is the daemon's default, and it is the whole point: one round trip carries the
      // names *and* the sizes the Explorer would otherwise ask for one at a time.
      const result = await client.listDir(machineId, path, { ...opts, stat: true });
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
        });
      }
      return entries;
    },

    async stat(path, opts = {}) {
      const hit = cached(path);
      if (hit) return hit;
      const stat = await client.stat(machineId, path, opts);
      const value: FileStat = {
        size: stat.size,
        isDir: stat.isDir,
        ...(stat.mtime === undefined ? {} : { mtime: stat.mtime }),
        ...(stat.ctime === undefined ? {} : { ctime: stat.ctime }),
      };
      remember(path, value);
      return value;
    },

    async readFile(path, opts = {}) {
      const { bytes, mtime } = await client.readFile(machineId, path, opts);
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
      });
      return text;
    },

    // `finally`, not "on success": a mutation that reports a failure may still have changed the
    // filesystem - a partially applied recursive delete, a write refused after the bytes landed -
    // and a cache that survives that is a cache describing a file that no longer exists.
    async writeFile(path, contents) {
      const bytes = encoder.encode(contents);
      try {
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
