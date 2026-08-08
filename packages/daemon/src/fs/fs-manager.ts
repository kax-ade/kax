import { lstat, mkdir, open, readdir, rename, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { homedir as defaultHomedir, platform as defaultPlatform } from "node:os";
import { basename, dirname, isAbsolute, parse, resolve } from "node:path";
import {
  FS_READ_CHUNK, FS_WRITE_CHUNK,
  type BinaryFrameHeaderMsg, type ClientCommandMsg, type DaemonEventMsg, type FsEntry,
  type FsErrorMsg, type FsRoot, type FsStatMsg, type RequestCancelMsg,
} from "@cadre/protocol";
import type { BinaryFrameMessage, ReplyContext } from "@cadre/transport";
import { RequestRegistry, type RequestHandle } from "../requests.js";
import { FsAuthorizer, fsDenial, isRelayConnection, type FsRequester } from "./authorizer.js";

export interface FsManagerDeps {
  /** Override for tests. Defaults to os.homedir(). */
  homedir?: () => string;
  /** "win32" | "linux" | "darwin" | ... defaults to process.platform. */
  platform?: NodeJS.Platform | string;
  /** Probes a Windows drive letter root (`"C:\\"`). Defaults to fs.access(). */
  driveProbe?: (path: string) => Promise<boolean>;
  /** Max entries returned per fs.listDir. Defaults to 2000. */
  maxEntries?: number;
  /** Structured log for truncation. Defaults to console.warn. */
  log?: (line: string) => void;
  /** Shared in-flight registry. Defaults to one owned by this manager. */
  requests?: RequestRegistry;
  /**
   * D2's policy point. **Without it every root-scoped operation is refused** (`no-policy`) — a
   * daemon that has not been told what is granted grants nothing. `fs.listDir`/`fs.roots` keep
   * their pre-existing unrestricted behaviour when it is absent, because a directory picker has to
   * be able to browse to a project that is not a root yet, and because removing that would break
   * every client shipped so far.
   */
  authorizer?: FsAuthorizer;
  /** Bytes per binary frame when streaming a file back. Default 1 MiB. Lower it for a transport
   *  with a message ceiling — SCTP refuses a data-channel message over ~256 KiB. */
  chunkBytes?: number;
  /** Refuse to read a file larger than this. Default 64 MiB. */
  maxReadBytes?: number;
  /** Refuse to buffer more than this for one write. Default 64 MiB. */
  maxWriteBytes?: number;
  /** How long an incomplete write may sit before it is discarded. Default 60 s. */
  pendingWriteTtlMs?: number;
  /** How many bulk transfers one connection may have assembling at once. Default 16. Bytes alone
   *  are not a limit if a caller can open a thousand transfers each just under the byte cap. */
  maxPendingWrites?: number;
}

/** Every command this manager answers. */
export const FS_COMMAND_TYPES = [
  "fs.listDir", "fs.roots",
  "fs.stat", "fs.readFile", "fs.writeFile", "fs.mkdir", "fs.delete", "fs.rename",
] as const;

export type FsCommand = Extract<ClientCommandMsg, { type: (typeof FS_COMMAND_TYPES)[number] }>;

/** Narrow a command to one this manager owns. Exported so a composition root routes by one
 *  predicate instead of a hand-maintained list that silently drops a new operation. */
export function isFsCommand(command: { type: string }): command is FsCommand {
  return (FS_COMMAND_TYPES as readonly string[]).includes(command.type);
}

const MIB = 1024 * 1024;

/** Separator inside a pending-write key. NUL appears in neither a connection id nor a request id,
 *  so the two components can never be confused for one another. */
const KEY_SEP = String.fromCharCode(0);

/**
 * Highest accepted chunk index. Bounds the completeness check, which is O(finalSeq) — a frame
 * claiming a two-billion `seq` would otherwise be a one-message denial of service, and it would
 * land before any authorization ran. At the 1 MiB default this still allows a 64 GiB transfer,
 * which the byte ceiling refuses long before this one does.
 */
const MAX_CHUNK_SEQ = 65_535;

/** A write whose command and whose bytes are still converging. */
interface PendingWrite {
  command?: Extract<FsCommand, { type: "fs.writeFile" }>;
  ctx: ReplyContext;
  chunks: Map<number, Uint8Array>;
  finalSeq?: number;
  /** Highest index seen, so completeness is O(1) rather than a walk to `finalSeq`. */
  maxSeq: number;
  bytes: number;
  /** Set once the write is doomed. The entry survives so the refusal can be *addressed* — a reply
   *  needs the `machineId`, and that may only arrive with the command. */
  rejected?: FsErrorMsg;
  /** Registered for the life of the transfer, not just of the command: the bytes may still be
   *  arriving when `handle()` returns, and a cancel must still be able to stop them. */
  request: RequestHandle;
  expire: () => void;
}

export class FsManager {
  private readonly homedir: () => string;
  private readonly platform: string;
  private readonly driveProbe: (path: string) => Promise<boolean>;
  private readonly maxEntries: number;
  private readonly log: (line: string) => void;
  private readonly authorizer?: FsAuthorizer;
  private readonly chunkBytes: number;
  private readonly maxReadBytes: number;
  private readonly maxWriteBytes: number;
  private readonly pendingWriteTtlMs: number;
  private readonly maxPendingWrites: number;
  /** connectionId + requestId -> a write still assembling. Dropped on completion, on timeout, and
   *  on disconnect: an unfinished upload must not outlive the caller that started it. */
  private readonly pendingWrites = new Map<string, PendingWrite>();
  /** One warning per process for an unpoliced relay browse; a per-request log would be noise. */
  private warnedUnpoliced = false;
  readonly requests: RequestRegistry;

  constructor(deps: FsManagerDeps = {}) {
    this.requests = deps.requests ?? new RequestRegistry();
    this.homedir = deps.homedir ?? defaultHomedir;
    this.platform = deps.platform ?? defaultPlatform();
    this.driveProbe = deps.driveProbe ?? (async (p) => {
      const { access } = await import("node:fs/promises");
      try { await access(p); return true; } catch { return false; }
    });
    this.maxEntries = deps.maxEntries ?? 2000;
    this.log = deps.log ?? ((line) => console.warn(line));
    this.authorizer = deps.authorizer;
    this.chunkBytes = deps.chunkBytes ?? MIB;
    this.maxReadBytes = deps.maxReadBytes ?? 64 * MIB;
    this.maxWriteBytes = deps.maxWriteBytes ?? 64 * MIB;
    this.pendingWriteTtlMs = deps.pendingWriteTtlMs ?? 60_000;
    this.maxPendingWrites = deps.maxPendingWrites ?? 16;
  }

  async handle(command: FsCommand, ctx: ReplyContext): Promise<void> {
    // A write registers itself: its request outlives this call, because the bytes may still be
    // arriving. Registering here as well would abort that registration — `RequestRegistry.begin`
    // treats a duplicate id from one connection as a supersession.
    if (command.type === "fs.writeFile") {
      await this.writeFile(command, ctx);
      return;
    }
    const handle = this.requests.begin(command.requestId, ctx);
    try {
      // `readdir` and the drive probes take no AbortSignal, so the work itself cannot be stopped
      // mid-flight; suppressing the reply is the observable half of cancellation, and the half the
      // caller actually needs — it has stopped listening. Anything with a signal-aware syscall
      // reads `handle.signal` and stops for real.
      switch (command.type) {
        case "fs.listDir": {
          const result = await this.listDir(command, ctx);
          if (!handle.cancelled) ctx.reply(result);
          return;
        }
        case "fs.roots": {
          const result = await this.roots(command, ctx);
          if (!handle.cancelled) ctx.reply(result);
          return;
        }
        case "fs.stat": {
          const result = await this.stat(command, ctx);
          if (!handle.cancelled) ctx.reply(result);
          return;
        }
        case "fs.readFile":
          await this.readFile(command, ctx, handle);
          return;
        case "fs.mkdir": {
          const result = await this.mkdir(command, ctx);
          if (!handle.cancelled) ctx.reply(result);
          return;
        }
        case "fs.delete": {
          const result = await this.remove(command, ctx);
          if (!handle.cancelled) ctx.reply(result);
          return;
        }
        case "fs.rename": {
          const result = await this.rename(command, ctx);
          if (!handle.cancelled) ctx.reply(result);
          return;
        }
      }
    } finally {
      handle.finish();
    }
  }

  /**
   * Inbound bulk payload: the content of an `fs.writeFile`.
   *
   * Chunks and their command may arrive in either order. Every ordered transport we have delivers
   * the text command first, but a caller that streams the bytes as it produces them is not wrong,
   * and a race that corrupts a file is not a race worth leaving open.
   */
  handleBinary(frame: BinaryFrameMessage, ctx: ReplyContext): void {
    if (frame.header.type !== FS_WRITE_CHUNK) return; // unknown bulk type: dropped, as text is
    // "Absent seq means the whole payload" (BinaryFrameHeader): one chunk, and it is the last.
    const seq = frame.header.seq ?? 0;
    const final = frame.header.final ?? frame.header.seq === undefined;
    // A ceiling on the *index*, not only on the total: without one, a single frame claiming
    // `seq: 2_000_000_000, final: true` would make the completeness check walk two billion
    // integers on the event loop before any authorization ran.
    if (seq > MAX_CHUNK_SEQ) return;
    const key = pendingKey(ctx.connectionId, frame.header.requestId);
    const existing = this.pendingWrites.get(key);
    // Cap the *number* of transfers as well as the bytes in each: 64 MiB apiece is only a limit if
    // a caller cannot open a thousand of them.
    if (!existing && this.countPendingFor(ctx.connectionId) >= this.maxPendingWrites) return;
    const pending = existing ?? this.newPending(key, ctx, frame.header.requestId);

    if (pending.rejected === undefined) {
      // Replace, and account for the replacement, so a re-sent chunk is not charged twice against
      // the ceiling and does not leave the older bytes in place.
      pending.bytes += frame.payload.byteLength - (pending.chunks.get(seq)?.byteLength ?? 0);
      // Copy: the transport may hand us a view into a pooled buffer it reuses after this returns.
      pending.chunks.set(seq, Uint8Array.from(frame.payload));
      pending.maxSeq = Math.max(pending.maxSeq, seq);
      if (final && pending.finalSeq !== undefined && pending.finalSeq !== seq) {
        // The sender contradicted itself. Honouring the newer `final` would write a prefix of the
        // file and report success.
        this.reject(pending, errno("EINVAL", `EINVAL: conflicting final chunk ${seq} after ${pending.finalSeq}`, pending.command?.path ?? ""));
      } else if (final) {
        pending.finalSeq = seq;
      }
      if (pending.bytes > this.maxWriteBytes) {
        this.reject(pending, fsDenial("too-large", pending.command?.path ?? "", "EFBIG"));
      }
    }
    void this.completeWrite(key);
  }

  /** Doom a transfer: free its bytes now, keep the entry so the caller gets an answer. */
  private reject(pending: PendingWrite, error: FsErrorMsg): void {
    pending.chunks.clear();
    pending.bytes = 0;
    pending.rejected = error;
  }

  private countPendingFor(connectionId: string): number {
    let count = 0;
    for (const key of this.pendingWrites.keys()) if (key.startsWith(`${connectionId}${KEY_SEP}`)) count += 1;
    return count;
  }

  /** Abandon one of *this caller's* in-flight requests. Always acknowledged; see
   *  {@link RequestRegistry.cancel}. */
  cancel(command: RequestCancelMsg, ctx: ReplyContext): void {
    // Registry first, and the order is load-bearing: a pending write holds a registration, and
    // `dropPending` finishes it. Dropping first would deregister the very request being cancelled,
    // so the acknowledgement would say `outcome: "unknown"` about work that was in fact stopped.
    this.requests.cancel(command, ctx);
    this.dropPending(pendingKey(ctx.connectionId, command.requestId));
  }

  /** A closed connection cancels everything it was waiting for, and abandons everything it was
   *  half-way through uploading. */
  onDisconnect(connectionId: string): void {
    // Same ordering rule as `cancel`: abort first, so an in-flight write sees a cancelled signal
    // rather than a deregistered one, then release the buffers.
    this.requests.cancelConnection(connectionId);
    for (const key of [...this.pendingWrites.keys()]) {
      if (key.startsWith(`${connectionId}${KEY_SEP}`)) this.dropPending(key);
    }
  }

  /* ---------------------------------------------------------------- *
   * Browse
   * ---------------------------------------------------------------- */

  private async listDir(
    command: Extract<FsCommand, { type: "fs.listDir" }>,
    ctx: ReplyContext,
  ): Promise<DaemonEventMsg> {
    const absolute = resolve(command.path);
    const parent = computeParent(absolute, this.platform);
    const refusal = await this.refuseBrowse(absolute, ctx);
    if (refusal) {
      return {
        type: "fs.listDir.result",
        requestId: command.requestId, machineId: command.machineId,
        // `parent` is computed from the caller's own input, so it leaks nothing they did not send.
        path: absolute, parent, entries: [],
        error: flatten(refusal), errorDetail: refusal,
      };
    }
    // A caller whose browsing is root-scoped does not get links followed. Following one reports
    // the *target's* type, size and mtime, and a link inside a granted root can point anywhere —
    // which would turn a listing into an oracle for files under no grant at all. The machine's own
    // user is not scoped and keeps the resolved view.
    const followLinks = !(await this.isScoped(ctx));
    try {
      const dirents = await readdir(absolute, { withFileTypes: true });
      const items: FsEntry[] = [];
      const links = new Set<string>();
      for (const d of dirents) {
        const child = joinPath(absolute, d.name, this.platform);
        let isDir = d.isDirectory();
        if (!isDir && d.isSymbolicLink()) {
          links.add(child);
          if (followLinks) {
            try { isDir = (await stat(child)).isDirectory(); } catch { /* dangling */ }
          }
        }
        items.push({ name: d.name, path: child, isDir });
      }
      items.sort((a, b) => (Number(b.isDir) - Number(a.isDir)) || a.name.localeCompare(b.name));
      let truncated: boolean | undefined;
      const limited = items.length > this.maxEntries ? items.slice(0, this.maxEntries) : items;
      if (limited.length < items.length) {
        truncated = true;
        this.log(`[cadred:fs] listDir truncated path=${absolute} total=${items.length} kept=${limited.length}`);
      }
      // Stat *after* truncation, so a directory the daemon refuses to list in full also refuses to
      // stat in full, and the cost is bounded by maxEntries rather than by the directory.
      if (command.stat !== false) await this.fillStats(limited, links, followLinks);
      return {
        type: "fs.listDir.result",
        requestId: command.requestId,
        machineId: command.machineId,
        path: absolute,
        parent,
        entries: limited,
        ...(truncated ? { truncated } : {}),
      };
    } catch (err) {
      const detail = fsErrorFrom(err, absolute);
      return {
        type: "fs.listDir.result",
        requestId: command.requestId,
        machineId: command.machineId,
        path: absolute,
        parent,
        entries: [],
        error: flatten(detail),
        errorDetail: detail,
      };
    }
  }

  /**
   * Fold the stat into the listing (decisions doc §2.2, condition 2).
   *
   * In parallel, because that is the entire point: the daemon fans out across libuv's threadpool,
   * where an `await` in a loop would not — pipelined 2000 stats measured 53 ms against 234 ms
   * sequential. A per-entry failure leaves `size`/`mtime` unset rather than failing the listing;
   * a file can disappear between the readdir and the stat, and a listing that dies because of one
   * of them is worse than one that omits its size.
   */
  private async fillStats(entries: FsEntry[], links: Set<string>, followLinks: boolean): Promise<void> {
    await Promise.all(entries.map(async (entry) => {
      try {
        // A link the caller may not follow is described by itself, not by its target.
        const s = !followLinks && links.has(entry.path) ? await lstat(entry.path) : await stat(entry.path);
        entry.size = s.size;
        entry.mtime = s.mtimeMs;
      } catch { /* vanished, or unreadable: name and isDir still stand */ }
    }));
  }

  /** True when this caller's browsing is confined to its grants. */
  private async isScoped(ctx: ReplyContext): Promise<boolean> {
    const authorizer = this.authorizer;
    if (!authorizer) return false;
    return authorizer.roleOf(requesterOf(ctx)) !== "owner";
  }

  private async roots(
    command: Extract<FsCommand, { type: "fs.roots" }>,
    ctx: ReplyContext,
  ): Promise<DaemonEventMsg> {
    const separator = this.platform === "win32" ? "\\" : "/";
    const scoped = await this.scopedRootsFor(ctx);
    if (scoped) {
      // A root-scoped caller is told what it has, not what the machine has. `home` would name the
      // machine's user, which is not theirs to know, so it is the first grant instead.
      return {
        type: "fs.roots.result",
        requestId: command.requestId, machineId: command.machineId,
        home: scoped[0]?.path ?? "", roots: scoped, separator, scoped: true,
      };
    }
    const home = this.homedir();
    if (this.platform !== "win32") {
      return {
        type: "fs.roots.result",
        requestId: command.requestId,
        machineId: command.machineId,
        home, roots: [{ name: "/", path: "/" }], separator,
      };
    }
    const candidates = "CDEFGHIJKLMNOPQRSTUVWXYZAB".split("");
    const present: FsRoot[] = [];
    for (const letter of candidates) {
      const path = `${letter}:\\`;
      if (await this.driveProbe(path)) present.push({ name: path, path });
    }
    return {
      type: "fs.roots.result",
      requestId: command.requestId,
      machineId: command.machineId,
      home, roots: present, separator,
    };
  }

  /* ---------------------------------------------------------------- *
   * Root-scoped operations
   * ---------------------------------------------------------------- */

  private async stat(
    command: Extract<FsCommand, { type: "fs.stat" }>,
    ctx: ReplyContext,
  ): Promise<DaemonEventMsg> {
    const absolute = absoluteOrEcho(command.path);
    const denial = this.refuseRelative(command.path) ?? await this.refuse(absolute, "read", ctx);
    if (denial) return this.statResult(command, absolute, denial);
    try {
      const link = await lstat(absolute);
      const isSymlink = link.isSymbolicLink();
      // Every other field describes the *target*: a client asking for a file's size wants the
      // file's size, not the length of the link's own path.
      const s = isSymlink ? await stat(absolute) : link;
      const value: FsStatMsg = {
        size: s.size, isDir: s.isDirectory(), mtime: s.mtimeMs, ctime: s.ctimeMs,
        ...(isSymlink ? { isSymlink } : {}),
      };
      return {
        type: "fs.stat.result",
        requestId: command.requestId, machineId: command.machineId,
        path: absolute, stat: value,
      };
    } catch (err) {
      return this.statResult(command, absolute, fsErrorFrom(err, absolute));
    }
  }

  private statResult(
    command: Extract<FsCommand, { type: "fs.stat" }>, path: string, error: FsErrorMsg,
  ): DaemonEventMsg {
    return {
      type: "fs.stat.result",
      requestId: command.requestId, machineId: command.machineId,
      path, error: flatten(error), errorDetail: error,
    };
  }

  /**
   * Read a file into binary frames, then terminate the request with a text result.
   *
   * The bytes never travel as base64-in-JSON — condition 1 of D1, and worth 28.8 ms against
   * 11.1 ms for 10 MiB. The terminal text frame is what carries the metadata and, more
   * importantly, the *structured error*: a failed read has no payload to attach one to.
   */
  private async readFile(
    command: Extract<FsCommand, { type: "fs.readFile" }>,
    ctx: ReplyContext,
    handle: RequestHandle,
  ): Promise<void> {
    const absolute = absoluteOrEcho(command.path);
    const finish = (error?: FsErrorMsg, ok?: { bytes: number; chunks: number; mtime?: number }): void => {
      if (handle.cancelled) return;
      ctx.reply({
        type: "fs.readFile.result",
        requestId: command.requestId, machineId: command.machineId, path: absolute,
        ...(ok === undefined ? {} : { bytes: ok.bytes, chunks: ok.chunks, ...(ok.mtime === undefined ? {} : { mtime: ok.mtime }) }),
        ...(error === undefined ? {} : { error: flatten(error), errorDetail: error }),
      });
    };
    const denial = this.refuseRelative(command.path) ?? await this.refuse(absolute, "read", ctx);
    if (denial) { finish(denial); return; }
    const replyBinary = ctx.replyBinary;
    if (!replyBinary) { finish(fsDenial("no-binary-channel", absolute, "ENOTSUP")); return; }
    let file: FileHandle | undefined;
    try {
      // One open handle for the size check, the mtime and the content. Through the *path* those
      // three are three separate lookups with two windows between them, in which the file can grow
      // past `maxReadBytes` or be replaced entirely — so the size guard would guard nothing and the
      // reported mtime would not describe the bytes that were sent.
      file = await open(absolute, "r");
      const s = await file.stat();
      if (s.isDirectory()) { finish(errno("EISDIR", `EISDIR: illegal operation on a directory, read '${absolute}'`, absolute)); return; }
      if (s.size > this.maxReadBytes) { finish(fsDenial("too-large", absolute, "EFBIG")); return; }
      const bytes = await file.readFile({ signal: handle.signal });
      if (handle.cancelled) return;
      if (bytes.byteLength > this.maxReadBytes) { finish(fsDenial("too-large", absolute, "EFBIG")); return; }
      const chunks = this.sendChunks(command, bytes, replyBinary);
      finish(undefined, { bytes: bytes.byteLength, chunks, mtime: s.mtimeMs });
    } catch (err) {
      // An aborted read is not a failure to report: the caller cancelled and has stopped listening.
      if (handle.cancelled) return;
      finish(fsErrorFrom(err, absolute));
    } finally {
      await file?.close().catch(() => undefined);
    }
  }

  /** Split a payload into `chunkBytes` frames, `seq`-numbered, the last marked `final`. A single
   *  frame still carries `seq: 0`/`final: true` so a reassembler has one shape to handle. */
  private sendChunks(
    command: Extract<FsCommand, { type: "fs.readFile" }>,
    bytes: Uint8Array,
    replyBinary: (header: BinaryFrameHeaderMsg, payload: Uint8Array) => void,
  ): number {
    const total = bytes.byteLength;
    let seq = 0;
    for (let offset = 0; offset < total; offset += this.chunkBytes) {
      const end = Math.min(offset + this.chunkBytes, total);
      replyBinary({
        type: FS_READ_CHUNK,
        requestId: command.requestId,
        machineId: command.machineId,
        seq,
        final: end >= total,
        contentType: "application/octet-stream",
      }, bytes.subarray(offset, end));
      seq += 1;
    }
    return seq;
  }

  /** The command half of a write. The bytes arrive through {@link handleBinary}; whichever half
   *  is last triggers the write. */
  private async writeFile(
    command: Extract<FsCommand, { type: "fs.writeFile" }>,
    ctx: ReplyContext,
  ): Promise<void> {
    const key = pendingKey(ctx.connectionId, command.requestId);
    const existing = this.pendingWrites.get(key);
    if (!existing && this.countPendingFor(ctx.connectionId) >= this.maxPendingWrites) {
      const error = fsDenial("too-many-requests", command.path);
      ctx.reply({
        type: "fs.writeFile.result",
        requestId: command.requestId, machineId: command.machineId, path: command.path,
        error: flatten(error), errorDetail: error,
      });
      return;
    }
    const pending = existing ?? this.newPending(key, ctx, command.requestId);
    pending.command = command;
    pending.ctx = ctx;
    await this.completeWrite(key);
  }

  private newPending(key: string, ctx: ReplyContext, requestId: string): PendingWrite {
    const timer = setTimeout(() => this.expirePending(key), this.pendingWriteTtlMs);
    timer.unref?.();
    const pending: PendingWrite = {
      ctx, chunks: new Map(), bytes: 0, maxSeq: -1,
      request: this.requests.begin(requestId, ctx),
      expire: () => clearTimeout(timer),
    };
    this.pendingWrites.set(key, pending);
    return pending;
  }

  /**
   * The TTL fired. Answer if there is anyone to answer — a transfer whose command never arrived
   * has no `machineId` to address a reply with, and a reply that fails validation is worse than
   * silence. When the command *is* here, saying so is the difference between a client that
   * retries and one that waits forever.
   */
  private expirePending(key: string): void {
    const pending = this.pendingWrites.get(key);
    if (!pending) return;
    const command = pending.command;
    this.dropPending(key);
    if (!command) return;
    const error = fsDenial("incomplete", command.path, "ETIMEDOUT");
    pending.ctx.reply({
      type: "fs.writeFile.result",
      requestId: command.requestId, machineId: command.machineId, path: resolve(command.path),
      error: flatten(error), errorDetail: error,
    });
  }

  private dropPending(key: string): void {
    const pending = this.pendingWrites.get(key);
    if (!pending) return;
    pending.expire();
    pending.request.finish();
    this.pendingWrites.delete(key);
  }

  /** Run the write once the command and every chunk up to `final` are present. */
  private async completeWrite(key: string): Promise<void> {
    const pending = this.pendingWrites.get(key);
    if (!pending) return;
    const command = pending.command;
    // The command carries the `machineId` every reply needs, so nothing can be answered before it
    // arrives — including a refusal.
    if (!command) return;
    if (pending.rejected === undefined) {
      // O(1): indices are unique keys and none exceeds `maxSeq`, so "every index up to finalSeq is
      // present" is exactly "maxSeq is finalSeq and there are finalSeq + 1 of them".
      if (pending.finalSeq === undefined) return;
      if (pending.maxSeq !== pending.finalSeq) return;
      if (pending.chunks.size !== pending.finalSeq + 1) return; // a gap: wait for the missing frame
    }
    const request = pending.request;
    this.dropPending(key);
    if (request.cancelled) return;
    const ctx = pending.ctx;
    const absolute = absoluteOrEcho(command.path);
    const reply = (error?: FsErrorMsg, ok?: { bytes: number; mtime?: number }): void => {
      ctx.reply({
        type: "fs.writeFile.result",
        requestId: command.requestId, machineId: command.machineId, path: absolute,
        ...(ok === undefined ? {} : { bytes: ok.bytes, ...(ok.mtime === undefined ? {} : { mtime: ok.mtime }) }),
        ...(error === undefined ? {} : { error: flatten(error), errorDetail: error }),
      });
    };
    if (pending.rejected) { reply({ ...pending.rejected, path: absolute }); return; }

    const denial = this.refuseRelative(command.path) ?? (await this.refuse(absolute, "write", ctx));
    if (denial) { reply(denial); return; }
    // Re-checked after the awaits above: `refuse` yields to the event loop, and a cancel or a
    // disconnect in that window means the caller is gone and the file must not be touched.
    if (request.cancelled) return;

    const payload = concat(pending.chunks, pending.finalSeq ?? -1);
    if (command.bytes !== undefined && command.bytes !== payload.byteLength) {
      // Refuse rather than half-apply: a truncated write that reports success is worse than one
      // that reports failure, because the file on disk is now wrong and nobody knows.
      reply(errno("EINVAL", `EINVAL: expected ${command.bytes} bytes, received ${payload.byteLength}`, absolute));
      return;
    }
    try {
      if (command.create === false && !(await pathExists(absolute))) {
        // Racy by construction — someone may create it in this gap — but the race is benign: the
        // caller asked not to create the file, and losing the race means it now exists and gets
        // written, which is what `create: false` was asking for.
        reply(errno("ENOENT", `ENOENT: no such file or directory, open '${absolute}'`, absolute));
        return;
      }
      // `wx` is the kernel's own exclusive create, so "does it exist" and "create it" are one
      // operation rather than two with a window between them.
      await writeFile(absolute, payload, command.overwrite === false ? { flag: "wx" } : {});
      const s = await stat(absolute).catch(() => undefined);
      reply(undefined, { bytes: payload.byteLength, ...(s ? { mtime: s.mtimeMs } : {}) });
    } catch (err) {
      reply(fsErrorFrom(err, absolute));
    }
  }

  private async mkdir(
    command: Extract<FsCommand, { type: "fs.mkdir" }>,
    ctx: ReplyContext,
  ): Promise<DaemonEventMsg> {
    const absolute = absoluteOrEcho(command.path);
    const done = (error?: FsErrorMsg): DaemonEventMsg => ({
      type: "fs.mkdir.result",
      requestId: command.requestId, machineId: command.machineId, path: absolute,
      ...(error === undefined ? {} : { error: flatten(error), errorDetail: error }),
    });
    const denial = this.refuseRelative(command.path) ?? await this.refuse(absolute, "write", ctx);
    if (denial) return done(denial);
    try {
      await mkdir(absolute, { recursive: command.recursive !== false });
      return done();
    } catch (err) {
      return done(fsErrorFrom(err, absolute));
    }
  }

  private async remove(
    command: Extract<FsCommand, { type: "fs.delete" }>,
    ctx: ReplyContext,
  ): Promise<DaemonEventMsg> {
    const absolute = absoluteOrEcho(command.path);
    const done = (error?: FsErrorMsg): DaemonEventMsg => ({
      type: "fs.delete.result",
      requestId: command.requestId, machineId: command.machineId, path: absolute,
      ...(error === undefined ? {} : { error: flatten(error), errorDetail: error }),
    });
    const denial = this.refuseRelative(command.path) ?? await this.refuse(absolute, "write", ctx);
    if (denial) return done(denial);
    try {
      const link = await lstat(absolute);
      if (link.isDirectory()) {
        // `rmdir` and not `rm`, because a non-empty directory must fail with ENOTEMPTY rather
        // than succeed quietly — the client seam says so explicitly.
        if (command.recursive === true) await rm(absolute, { recursive: true, force: true });
        else await rmdir(absolute);
      } else {
        await unlink(absolute); // a symlink is unlinked, never followed
      }
      return done();
    } catch (err) {
      return done(fsErrorFrom(err, absolute));
    }
  }

  private async rename(
    command: Extract<FsCommand, { type: "fs.rename" }>,
    ctx: ReplyContext,
  ): Promise<DaemonEventMsg> {
    const from = absoluteOrEcho(command.from);
    const to = absoluteOrEcho(command.to);
    const done = (error?: FsErrorMsg): DaemonEventMsg => ({
      type: "fs.rename.result",
      requestId: command.requestId, machineId: command.machineId, from, to,
      ...(error === undefined ? {} : { error: flatten(error), errorDetail: error }),
    });
    // Both ends are writes, and both are checked: a move is a delete at one path and a create at
    // the other, so a grant covering only one of them is not a grant to move between them.
    const denial = this.refuseRelative(command.from) ?? this.refuseRelative(command.to)
      ?? (await this.refuse(from, "write", ctx)) ?? (await this.refuse(to, "write", ctx));
    if (denial) return done(denial);
    try {
      if (command.overwrite !== true && !(await isSelfRename(from, to))) {
        if (await pathExists(to)) return done(errno("EEXIST", `EEXIST: file already exists, rename '${from}' -> '${to}'`, to));
      }
      await rename(from, to);
      return done();
    } catch (err) {
      return done(fsErrorFrom(err, to));
    }
  }

  /* ---------------------------------------------------------------- *
   * Policy
   * ---------------------------------------------------------------- */

  /**
   * The single choke point for the root-scoped operations. Returns the refusal to send, or
   * `undefined` when the request may proceed.
   *
   * No authorizer means no grants, so every one of these is refused. That is deliberate: these
   * operations read and write file *content*, and a daemon whose composition root has not said
   * what is shared must not be guessing.
   */
  private async refuse(path: string, access: "read" | "write", ctx: ReplyContext): Promise<FsErrorMsg | undefined> {
    if (!this.authorizer) return fsDenial("no-policy", path);
    const decision = await this.authorizer.authorize(requesterOf(ctx), path, access);
    return decision.allowed ? undefined : fsDenial(decision.reason, path);
  }

  /**
   * Root-scoped operations take absolute paths only.
   *
   * A relative path has no meaning across a wire — the daemon's process cwd is not something the
   * caller knows, and resolving against it would answer a question nobody asked. Refusing before
   * `resolve` also keeps that cwd out of the reply: a denial for `"x"` echoes `"x"`, not the
   * daemon's working directory with `x` on the end.
   */
  private refuseRelative(path: string): FsErrorMsg | undefined {
    if (isAbsolute(path)) return undefined;
    return errno("EINVAL", `EINVAL: path must be absolute, got '${path}'`, path);
  }

  /**
   * Browse is scoped only for callers who are not the machine's owner.
   *
   * The owner browsing their own machine is the directory picker, which must reach a project
   * before that project can become a root; scoping it would make adding one impossible. Everyone
   * else — every relay principal — sees names only inside their grants.
   */
  private async refuseBrowse(path: string, ctx: ReplyContext): Promise<FsErrorMsg | undefined> {
    const authorizer = this.authorizer;
    if (!authorizer) {
      // Unrestricted browsing is the behaviour that predates D2, and it is kept so a client built
      // before this change still works. It is *not* what a shared machine should do, and a remote
      // caller reaching it means the composition root never installed a policy — say so, once per
      // process, rather than leaving it to be discovered.
      if (isRelayConnection(ctx.connectionId) && !this.warnedUnpoliced) {
        this.warnedUnpoliced = true;
        this.log(
          "[cadred:fs] a relay caller is browsing this machine with no filesystem policy configured: " +
          "every directory is listable. Pass FsManager an FsAuthorizer to scope it to the granted roots (D2).",
        );
      }
      return undefined;
    }
    const requester = requesterOf(ctx);
    if (authorizer.roleOf(requester) === "owner") return undefined;
    const decision = await authorizer.authorize(requester, path, "read");
    return decision.allowed ? undefined : fsDenial(decision.reason, path);
  }

  /** The caller's grants when their browsing is root-scoped, `undefined` when it is not. */
  private async scopedRootsFor(ctx: ReplyContext): Promise<FsRoot[] | undefined> {
    const authorizer = this.authorizer;
    if (!authorizer) return undefined;
    const requester = requesterOf(ctx);
    if (authorizer.roleOf(requester) === "owner") return undefined;
    const grants = await authorizer.rootsFor(requester);
    return grants.map((grant) => ({
      name: grant.name ?? (basename(grant.path) || grant.path),
      path: grant.path,
      kind: grant.kind,
      id: grant.id,
    }));
  }
}

function requesterOf(ctx: ReplyContext): FsRequester {
  return { connectionId: ctx.connectionId, ...(ctx.identity ? { identity: ctx.identity } : {}) };
}

/**
 * The absolute form of a path, or the path untouched when it is not absolute.
 *
 * Never `resolve`s a relative path: the root-scoped operations refuse those outright
 * ({@link FsManager.refuseRelative}), and resolving one against the daemon's process cwd only to
 * refuse it would put that cwd in the reply.
 */
function absoluteOrEcho(path: string): string {
  return isAbsolute(path) ? resolve(path) : path;
}

function pendingKey(connectionId: string, requestId: string): string {
  return `${connectionId}${KEY_SEP}${requestId}`;
}

function concat(chunks: Map<number, Uint8Array>, finalSeq: number): Uint8Array {
  let total = 0;
  for (let seq = 0; seq <= finalSeq; seq += 1) total += chunks.get(seq)?.byteLength ?? 0;
  const out = new Uint8Array(total);
  let offset = 0;
  for (let seq = 0; seq <= finalSeq; seq += 1) {
    const part = chunks.get(seq);
    if (!part) continue;
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

/** Absent means **absent**, not "we could not tell". Any error other than ENOENT is reported as
 *  present, so an unreadable target is never mistaken for a free name and overwritten. */
async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code !== "ENOENT";
  }
}

/**
 * True when "the target already exists" is really "the target *is* the source" — a case-only
 * rename on a case-insensitive filesystem, which the client seam calls out as a legitimate move
 * rather than a clash.
 *
 * Identity is decided by `(dev, ino)` and not by the names, because on a case-*sensitive*
 * filesystem `a.txt` and `A.TXT` are two different files and renaming one onto the other with
 * `overwrite: false` must fail. Windows reports `ino` as 0 on filesystems with no file index, so
 * there the name comparison is the only signal left and is used as the fallback.
 */
async function isSelfRename(from: string, to: string): Promise<boolean> {
  if (from === to) return true;
  if (from.toLowerCase() !== to.toLowerCase()) return false;
  const [source, target] = await Promise.all([lstatOrNull(from), lstatOrNull(to)]);
  if (!source || !target) return false;
  if (Number(target.ino) === 0 || Number(source.ino) === 0) return true; // no usable file index
  return source.ino === target.ino && source.dev === target.dev;
}

async function lstatOrNull(path: string): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  try { return await lstat(path); } catch { return null; }
}

/** The one-line form, for logs and for the `error` string that predates {@link FsErrorMsg}. */
function flatten(error: FsErrorMsg): string {
  return error.message.startsWith(error.code) ? error.message : `${error.code} ${error.message}`.trim();
}

function errno(code: string, message: string, path: string): FsErrorMsg {
  return { code, message, path };
}

/**
 * Translate whatever `node:fs` threw into the structured shape.
 *
 * `code` is passed through verbatim, because the client's errno →`FileSystemProviderError` mapping
 * keys on exactly these strings — the whole reason the structured shape exists is that the mapping
 * had nowhere to travel and was being re-guessed from a flattened string on the far side.
 */
export function fsErrorFrom(err: unknown, path: string): FsErrorMsg {
  const e = err as NodeJS.ErrnoException | undefined;
  const code = typeof e?.code === "string" && e.code.length > 0 ? e.code : "EUNKNOWN";
  const message = err instanceof Error ? err.message : String(err);
  return {
    code,
    message,
    path,
    ...(typeof e?.errno === "number" ? { errno: e.errno } : {}),
    ...(typeof e?.syscall === "string" ? { syscall: e.syscall } : {}),
  };
}

function computeParent(p: string, platform: string | NodeJS.Platform): string | null {
  if (platform === "win32") {
    const parsed = parse(p);
    if (p.replace(/[\\/]+$/, "") === parsed.root.replace(/[\\/]+$/, "")) return null;
  } else {
    if (p === "/") return null;
  }
  const parent = dirname(p);
  if (parent === p) return null;
  return parent;
}

function joinPath(base: string, name: string, platform: string | NodeJS.Platform): string {
  const s = platform === "win32" ? "\\" : "/";
  const trimmed = base.endsWith(s) ? base.slice(0, -1) : base;
  // On POSIX root "/" we drop the trim above; re-add the separator.
  const prefix = base === "/" ? "" : trimmed;
  return `${prefix}${s}${name}`;
}
