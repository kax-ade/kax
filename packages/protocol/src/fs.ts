import { z } from "./zod.js";
import { MachineId, RequestId } from "./primitives.js";
import { type OpenEnum, openEnum } from "./open-enum.js";

export const FsListDirCmd = z.object({
  type: z.literal("fs.listDir"),
  machineId: MachineId,
  path: z.string().min(1),
  requestId: RequestId,
  /**
   * Fill `size`/`mtime` on every entry. Default **on**: the Explorer needs both for its etag, and
   * a client that has to ask per entry issues one `readDir` plus N `stat` round trips — the N+1
   * that turns a 26 µs request into a complaint (decisions doc §2.2, condition 2). The opt-out
   * exists for callers that only need names, such as a directory picker.
   */
  stat: z.boolean().optional(),
});
export type FsListDirCmdMsg = z.infer<typeof FsListDirCmd>;

export const FsRootsCmd = z.object({
  type: z.literal("fs.roots"),
  machineId: MachineId,
  requestId: RequestId,
});
export type FsRootsCmdMsg = z.infer<typeof FsRootsCmd>;

/* ------------------------------------------------------------------ *
 * Errors
 * ------------------------------------------------------------------ */

/**
 * Why the daemon refused, when the refusal is *ours* rather than the operating system's.
 *
 * A `z.string()` and not a `z.enum()` on purpose: an enum member added later would make an older
 * peer's zod parse fail, and a failed parse drops the whole frame — turning an additive change into
 * a hung request (compatibility policy §8). Readers must treat an unrecognised reason as "denied,
 * reason unspecified". {@link FS_DENIAL_REASONS} is the current list, for authors, not for parsers.
 */
export const FS_DENIAL_REASONS = [
  /** The path is under no root this caller has been granted. Deny-by-default (D2). */
  "outside-roots",
  /** The path resolves, through a link, to a location outside every granted root. */
  "symlink-escape",
  /** The caller's role is read-only (viewer / observer) and the operation writes. */
  "read-only-role",
  /** The caller has no role on this machine at all — not shared with, or unidentified. */
  "no-role",
  /** The daemon was not configured with a filesystem policy, so nothing is granted. */
  "no-policy",
  /** The transport carrying this request cannot move bulk payloads. */
  "no-binary-channel",
  /** The payload exceeds the daemon's configured ceiling. */
  "too-large",
  /** This caller has too many bulk transfers in flight. */
  "too-many-requests",
  /** A bulk transfer was abandoned before its content arrived. */
  "incomplete",
  /**
   * `fs.openNative` only: the request did not come from a client on the daemon's own machine. Handing
   * a file to the OS opens a window on *that* machine's screen, which is nobody's business but the
   * person sitting at it.
   */
  "not-local",
  /**
   * `fs.openNative` only: opening this file with its default program would run it (an executable, a
   * script, an installer, a shortcut). Asked again with `allowExecutable` after the person confirmed.
   */
  "executable",
] as const;
export const FsDenialReason = openEnum(FS_DENIAL_REASONS);
export type FsDenialReason = OpenEnum<(typeof FS_DENIAL_REASONS)[number]>;

/**
 * A filesystem failure, structured enough to survive the wire.
 *
 * The client already owns a full errno → `FileSystemProviderError` mapping
 * (`packages/client/src/workbench/fsProvider.ts`), and until now it had nowhere structured to
 * travel: a daemon reply carried one flattened string and the mapping had to be re-guessed from it.
 * `code` is the symbolic errno the mapping keys on, verbatim (`"ENOENT"`, `"EACCES"`, …), or
 * `"EUNKNOWN"` when the platform gave none.
 *
 * **A refusal is not a miss.** `denied` set means CADRE refused; `code` is then `"EACCES"` and the
 * daemon touched no filesystem to decide it, so a path outside every root produces byte-identical
 * output whether or not it exists.
 */
export const FsError = z.object({
  /** Symbolic errno, uppercase, or `"EUNKNOWN"`. Never a sentence. */
  code: z.string().min(1),
  /** Human-readable. Safe to log; for a denial it is fixed text that reveals nothing. */
  message: z.string(),
  /** Set only for a CADRE refusal. See {@link FS_DENIAL_REASONS}. */
  denied: FsDenialReason.optional(),
  /** The path the failure is about, echoed back so a log line stands alone. */
  path: z.string().optional(),
  /** Platform errno number, when the runtime supplied one. */
  errno: z.number().int().optional(),
  /** Failing syscall (`"open"`, `"rename"`, …), when the runtime supplied one. */
  syscall: z.string().optional(),
});
export type FsErrorMsg = z.infer<typeof FsError>;

/* ------------------------------------------------------------------ *
 * Stat
 * ------------------------------------------------------------------ */

/**
 * Mirrors `FileStat` in `packages/client/src/fs/types.ts`.
 *
 * `mtime`/`ctime` are epoch milliseconds and optional: not every backend has them, and 0 is a real
 * timestamp, so "unknown" must stay distinguishable from "the epoch".
 */
export const FsStat = z.object({
  size: z.number().nonnegative(),
  isDir: z.boolean(),
  mtime: z.number().optional(),
  ctime: z.number().optional(),
  /** True when the *name* was a link, even though every other field describes its target. */
  isSymlink: z.boolean().optional(),
});
export type FsStatMsg = z.infer<typeof FsStat>;

export const FsEntry = z.object({
  name: z.string(),
  path: z.string(),
  isDir: z.boolean(),
  /**
   * Bytes, and epoch-millisecond mtime, for this entry — the stat folded into the listing
   * (decisions doc §2.2, condition 2). Both optional: a per-entry `stat` may fail (a dangling
   * link, a file deleted between the readdir and the stat) without failing the listing, and the
   * caller may have opted out with `fs.listDir.stat: false`.
   */
  size: z.number().nonnegative().optional(),
  mtime: z.number().optional(),
});
export type FsEntry = z.infer<typeof FsEntry>;

export const FsListDirResult = z.object({
  type: z.literal("fs.listDir.result"),
  requestId: RequestId,
  machineId: MachineId,
  path: z.string(),
  parent: z.string().nullable(),
  entries: z.array(FsEntry),
  truncated: z.boolean().optional(),
  /** Flattened summary. Predates {@link FsError}; kept verbatim for clients that read it. */
  error: z.string().optional(),
  /** The same failure, structured. Always set when `error` is. */
  errorDetail: FsError.optional(),
});
export type FsListDirResultMsg = z.infer<typeof FsListDirResult>;

export const FsRoot = z.object({
  name: z.string(),
  path: z.string(),
  /** Which grant this root came from, for a caller whose view is root-scoped. Absent on the
   *  machine's own filesystem roots (`/`, `C:\`). */
  kind: z.string().optional(),
  id: z.string().optional(),
});
export type FsRoot = z.infer<typeof FsRoot>;

export const FsRootsResult = z.object({
  type: z.literal("fs.roots.result"),
  requestId: RequestId,
  machineId: MachineId,
  home: z.string(),
  roots: z.array(FsRoot),
  separator: z.string(),
  error: z.string().optional(),
  errorDetail: FsError.optional(),
  /** True when `roots` are the caller's *grants* rather than the machine's filesystem roots —
   *  i.e. this caller may not browse outside them. */
  scoped: z.boolean().optional(),
});
export type FsRootsResultMsg = z.infer<typeof FsRootsResult>;

/* ------------------------------------------------------------------ *
 * Root-scoped operations (D1)
 *
 * Every one of these is refused unless the path lies under a root the caller has been granted, and
 * every one that writes is refused for a read-only role. The check is daemon-side and is the real
 * one; the client keeps its own for fast feedback, but that copy is advisory (§2.3).
 * ------------------------------------------------------------------ */

export const FsStatCmd = z.object({
  type: z.literal("fs.stat"),
  machineId: MachineId,
  path: z.string().min(1),
  requestId: RequestId,
});
export type FsStatCmdMsg = z.infer<typeof FsStatCmd>;

export const FsStatResult = z.object({
  type: z.literal("fs.stat.result"),
  requestId: RequestId,
  machineId: MachineId,
  path: z.string(),
  stat: FsStat.optional(),
  error: z.string().optional(),
  errorDetail: FsError.optional(),
});
export type FsStatResultMsg = z.infer<typeof FsStatResult>;

/**
 * Read a file. **The bytes never travel in this message's reply.**
 *
 * Content rides binary frames ({@link FS_READ_CHUNK}) correlated by `requestId`, then
 * `fs.readFile.result` terminates the request with the metadata and any failure. Measured, a
 * 10 MiB payload is 28.8 ms as base64-in-JSON against 11.1 ms as raw bytes — condition 1 of D1,
 * and the reason binary frames exist at all (decisions doc §2.1, re-measured §3.2).
 */
export const FsReadFileCmd = z.object({
  type: z.literal("fs.readFile"),
  machineId: MachineId,
  path: z.string().min(1),
  requestId: RequestId,
});
export type FsReadFileCmdMsg = z.infer<typeof FsReadFileCmd>;

export const FsReadFileResult = z.object({
  type: z.literal("fs.readFile.result"),
  requestId: RequestId,
  machineId: MachineId,
  path: z.string(),
  /** Total payload bytes sent across the chunks. Absent on failure. */
  bytes: z.number().nonnegative().optional(),
  /** How many binary frames carried it. 0 for an empty file. */
  chunks: z.number().int().nonnegative().optional(),
  /** The file's mtime at read time, so a caller can build VS Code's `size + mtime` etag without a
   *  second round trip. */
  mtime: z.number().optional(),
  error: z.string().optional(),
  errorDetail: FsError.optional(),
});
export type FsReadFileResultMsg = z.infer<typeof FsReadFileResult>;

/**
 * Write a file. The content arrives as binary frames ({@link FS_WRITE_CHUNK}) under the same
 * `requestId`; this message carries only the path and the mode.
 *
 * Order does not matter — the daemon buffers chunks that arrive before their command and vice
 * versa — but the write does not start until both the command and the frame marked `final` are in.
 */
export const FsWriteFileCmd = z.object({
  type: z.literal("fs.writeFile"),
  machineId: MachineId,
  path: z.string().min(1),
  requestId: RequestId,
  /** Create the file when it does not exist. Default true. */
  create: z.boolean().optional(),
  /** Replace an existing file. Default true; false fails with `EEXIST`. */
  overwrite: z.boolean().optional(),
  /** Expected total payload bytes. Advisory: when set and the chunks disagree the write is
   *  refused rather than half-applied. */
  bytes: z.number().nonnegative().optional(),
});
export type FsWriteFileCmdMsg = z.infer<typeof FsWriteFileCmd>;

export const FsWriteFileResult = z.object({
  type: z.literal("fs.writeFile.result"),
  requestId: RequestId,
  machineId: MachineId,
  path: z.string(),
  bytes: z.number().nonnegative().optional(),
  mtime: z.number().optional(),
  error: z.string().optional(),
  errorDetail: FsError.optional(),
});
export type FsWriteFileResultMsg = z.infer<typeof FsWriteFileResult>;

export const FsMkdirCmd = z.object({
  type: z.literal("fs.mkdir"),
  machineId: MachineId,
  path: z.string().min(1),
  requestId: RequestId,
  /** Create missing parents (still only within a granted root). Default true, matching the client
   *  seam, which documents that failing on an existing parent chain is the more surprising
   *  behaviour. */
  recursive: z.boolean().optional(),
});
export type FsMkdirCmdMsg = z.infer<typeof FsMkdirCmd>;

export const FsMkdirResult = z.object({
  type: z.literal("fs.mkdir.result"),
  requestId: RequestId,
  machineId: MachineId,
  path: z.string(),
  error: z.string().optional(),
  errorDetail: FsError.optional(),
});
export type FsMkdirResultMsg = z.infer<typeof FsMkdirResult>;

export const FsDeleteCmd = z.object({
  type: z.literal("fs.delete"),
  machineId: MachineId,
  path: z.string().min(1),
  requestId: RequestId,
  /** Default false. A non-empty directory then fails with `ENOTEMPTY` rather than silently
   *  succeeding. */
  recursive: z.boolean().optional(),
});
export type FsDeleteCmdMsg = z.infer<typeof FsDeleteCmd>;

export const FsDeleteResult = z.object({
  type: z.literal("fs.delete.result"),
  requestId: RequestId,
  machineId: MachineId,
  path: z.string(),
  error: z.string().optional(),
  errorDetail: FsError.optional(),
});
export type FsDeleteResultMsg = z.infer<typeof FsDeleteResult>;

export const FsRenameCmd = z.object({
  type: z.literal("fs.rename"),
  machineId: MachineId,
  from: z.string().min(1),
  to: z.string().min(1),
  requestId: RequestId,
  /** Default false: an existing target fails with `EEXIST`. */
  overwrite: z.boolean().optional(),
});
export type FsRenameCmdMsg = z.infer<typeof FsRenameCmd>;

export const FsRenameResult = z.object({
  type: z.literal("fs.rename.result"),
  requestId: RequestId,
  machineId: MachineId,
  from: z.string(),
  to: z.string(),
  error: z.string().optional(),
  errorDetail: FsError.optional(),
});
export type FsRenameResultMsg = z.infer<typeof FsRenameResult>;

/* ------------------------------------------------------------------ *
 * Native open (#1378, #1379, #1386)
 * ------------------------------------------------------------------ */

/**
 * What `fs.openNative` asks the OS to do with a file.
 *
 * - `reveal` — show it in the file manager (Explorer, Finder), selected.
 * - `open` — open it with the program the OS associates with it.
 */
export const FS_NATIVE_ACTIONS = ["reveal", "open"] as const;
export const FsNativeAction = openEnum(FS_NATIVE_ACTIONS);
export type FsNativeAction = OpenEnum<(typeof FS_NATIVE_ACTIONS)[number]>;

/**
 * Hand a file named in a conversation to the **daemon machine's** desktop.
 *
 * A daemon command rather than a desktop-shell one because only the daemon knows what is granted:
 * the path has to resolve, through every link, inside a project, a worktree, or the cwd of the
 * session named by `sessionId` — the `fs.*` grant check without its owner-only out-of-root read
 * exception. A webview that told the shell which roots were safe would be a webview deciding its own
 * permissions. Refused with `not-local` for anything but a client on the daemon's own machine, and
 * with `executable` for a file that opening would run, until the person confirms (`allowExecutable`).
 */
export const FsOpenNativeCmd = z.object({
  type: z.literal("fs.openNative"),
  machineId: MachineId,
  path: z.string().min(1),
  requestId: RequestId,
  action: FsNativeAction,
  /** The conversation the path was named in. Its cwd counts as a root for this request only. */
  sessionId: z.string().min(1).optional(),
  /** The person confirmed that opening this file runs it. Ignored by `reveal`. */
  allowExecutable: z.boolean().optional(),
});
export type FsOpenNativeCmdMsg = z.infer<typeof FsOpenNativeCmd>;

export const FsOpenNativeResult = z.object({
  type: z.literal("fs.openNative.result"),
  requestId: RequestId,
  machineId: MachineId,
  path: z.string(),
  error: z.string().optional(),
  errorDetail: FsError.optional(),
});
export type FsOpenNativeResultMsg = z.infer<typeof FsOpenNativeResult>;

/**
 * `BinaryFrameHeader.type` for file content in each direction. Namespaced strings rather than an
 * enum, exactly as the header documents: an unrecognised type is dropped, not fatal.
 */
export const FS_READ_CHUNK = "fs.readFile.chunk";
export const FS_WRITE_CHUNK = "fs.writeFile.chunk";
