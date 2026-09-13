/**
 * A VS Code filesystem provider for the `cadre://` scheme, backed by our own
 * `src/fs` seam (design doc 2026-08-08-workbench-views-assistant-ui, section 6).
 *
 * ## Why a custom scheme
 *
 * A `file:` provider is global to the page and keyed only by absolute path, so
 * two machines that both have `C:\repo` collapse onto the same URI: reads route
 * to whichever machine registered last, workspace roots collide, and a remote
 * session can display unrelated local files. Resources are therefore addressed
 * as `cadre://<machineId>/<path>` and the provider routes by **authority**.
 *
 * ## URI encoding (chosen deliberately; see fsProvider.test.ts for the proofs)
 *
 * - **authority = the machine id, lower-cased.** `URI.toString()` lower-cases the
 *   authority, so an id containing upper-case letters does not survive a
 *   `toString()` -> `parse()` round trip and the same file would end up with two
 *   identities. Lower-casing at construction makes the round trip exact. The
 *   consequence is a documented product constraint: **machine ids must be unique
 *   case-insensitively**. `MachineFileSystemRegistry` enforces it at registration.
 *   Everything else (spaces, `@`, non-ASCII) percent-encodes and round-trips, so
 *   no further escaping is applied.
 * - **path = the POSIX-normalized absolute path, with a leading `/`.** On Windows
 *   the drive letter stays as the first segment and is **lower-cased**
 *   (`C:\work\cadre` -> `cadre://m-1/c:/work/cadre`, `uri.path === "/c:/work/cadre"`),
 *   because `URI.toString()` lower-cases a drive letter too, and because that is
 *   exactly what `URI.file()` produces for the `file:` scheme.
 * - Converting **back** to a filesystem path re-upper-cases the drive letter, to
 *   match the casing the daemon reports for session roots - `isUnderRoot` is a
 *   string comparison, so handing `c:/work/cadre/a.ts` to a filesystem rooted at
 *   `C:/work/cadre` would be refused as an escape. The round trip is therefore
 *   **canonicalizing, not byte-identical**: `c:/x` and `C:/x` both map to
 *   `cadre://m/c:/x` and both come back as `C:/x`.
 * - A leading `/<letter>:` is only treated as a drive **on Windows**. Elsewhere it
 *   is an ordinary directory named `c:`. One consequence is unavoidable: on a
 *   case-sensitive machine a top-level directory literally named `C:` loses its
 *   case in the *string* form of the URI, because `URI.toString()` folds a
 *   leading drive letter for every scheme. `URI` objects are unaffected; only a
 *   `toString()` -> `parse()` trip through such a path is lossy.
 *
 * ## Known limitations (stated, not overlooked)
 *
 * - `watch()` is a no-op. The protocol carries no watch operation, so the tree
 *   does not live-update on **external** writes. Events for *our own* writes are
 *   synthesized and are not optional.
 * - **Reads carry bytes; writes are still text, UTF-8.** A seam that implements
 *   `readFileBytes` (the daemon one does) serves reads undecoded, which is what
 *   lets a markdown preview draw a PNG. A seam without it falls back to the text
 *   read and non-UTF-8 files go on failing at the seam. Writes of non-UTF-8 bytes
 *   are refused in either case rather than silently mangled - widening that half
 *   needs a protocol change, not a cast.
 * - `mtime`/`ctime` are 0 unless the seam supplies them. The daemon seam does
 *   (`fs.stat` reports both, and `fs.listDir` folds `mtime` into every entry), so
 *   the etag VS Code derives from mtime+size is real; a seam that omits them
 *   degrades to size-only conflict detection rather than failing.
 * - **Symlink policy: the daemon's, and this provider's root check is lexical.**
 *   The seam exposes no `lstat`/`realpath`, so links are followed transparently
 *   and never reported as `FileType.SymbolicLink`. The real boundary is the
 *   daemon's, which resolves both sides before comparing and so cannot be walked
 *   through by a link; the check *here* contains path syntax, not the filesystem,
 *   and is advisory fast feedback (decisions doc §2.3).
 * - `create`/`overwrite` are checked and then acted on, not enforced atomically:
 *   the seam has no exclusive-create, so a concurrent writer can win the race.
 * - **UNC paths are refused.** See `toUriPath`.
 * - The provider folds path case on Windows, but `src/fs/sandbox.ts` does not:
 *   a differently-cased path this provider admits can still be refused by the
 *   local seam's own root check. In practice every URI descends from the session
 *   root's own casing, so the two agree.
 */

import { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";
import { Emitter, type Event } from "@codingame/monaco-vscode-api/vscode/vs/base/common/event";
import type { IDisposable } from "@codingame/monaco-vscode-api/vscode/vs/base/common/lifecycle";
import {
  FileChangeType,
  FileSystemProviderCapabilities,
  FileSystemProviderErrorCode,
  FileType,
  createFileSystemProviderError,
  type IFileChange,
  type IFileDeleteOptions,
  type IFileOverwriteOptions,
  type IFileSystemProviderWithFileReadWriteCapability,
  type IFileWriteOptions,
  toFileSystemProviderErrorCode,
  type IStat,
} from "@codingame/monaco-vscode-api/vscode/vs/platform/files/common/files";

import type { FileStat, FileSystem } from "../fs/types.js";
import { usesWindowsPaths } from "@cadre/protocol";

import { DaemonUnavailableError } from "../fs/types.js";
import { isUnderRoot, normalize } from "../fs/sandbox.js";
import { detectWindows } from "./hostPlatform.js";

// Re-exported so that moving it out of this module - see `hostPlatform.ts` - moved nothing else.
export { detectWindows };

export const CADRE_SCHEME = "cadre";

// ---------------------------------------------------------------------------
// Platform
// ---------------------------------------------------------------------------

/**
 * Windows changes three things: `/c:/...` means a drive, path comparison folds
 * case, and the OS error numbers in seam messages are the Win32 ones.
 *
 * **Whose Windows, though.** These rules belong to the machine whose filesystem
 * is being addressed - a session `cwd` comes from a daemon, which since Phase 5
 * may be on an entirely different OS from the browser rendering this. Sniffing
 * `navigator.platform` answered the wrong question and broke every
 * Linux-or-macOS client attached to a Windows machine: `C:/work` took the posix
 * branch, had no leading `/`, and the workbench refused to boot (#33). The
 * machine now says so itself (`MachineInfo.pathStyle`), and the two places that
 * remain free to decide - an unregistered machine, or a daemon too old to have
 * the field - go through `usesWindowsPaths`, which reads the *path*. It is never
 * the reader's own OS.
 *
 * **This is now the only case-folding policy in the client.** `services.ts` used
 * to run a second one that folded on macOS as well, for the `file:`-URI ->
 * session routing behind the dock's `openEditor` bridge. The views-mode cutover
 * deleted that bridge (VS Code opens editors itself, and resources are addressed
 * as `cadre://`), so the divergence is resolved by there being one rule left.
 * Windows-only is the rule that survived, deliberately: on a case-sensitive macOS
 * volume folding would let `/srv/Root/secret` pass a root check for `/srv/root`,
 * whereas *not* folding on a case-insensitive volume only risks two URIs naming
 * one file - a cosmetic failure rather than a boundary failure.
 */

export interface PathOptions {
  /**
   * This machine's path semantics, from `MachineInfo.pathStyle` by way of
   * `usesWindowsPaths`. Omitted means "nobody said": the path's own shape
   * decides (a drive letter, a UNC prefix or a backslash is evidence a POSIX
   * absolute path cannot carry), **not** the platform this code is running on.
   */
  windows?: boolean;
}

const DRIVE = /^[a-zA-Z]:/;

// ---------------------------------------------------------------------------
// URI <-> path
// ---------------------------------------------------------------------------

/** Build the `cadre://<machineId>/<path>` URI for a filesystem path. */
export function toCadreUri(machineId: string, path: string, opts: PathOptions = {}): URI {
  const authority = toAuthority(machineId);
  return URI.from({ scheme: CADRE_SCHEME, authority, path: toUriPath(path, opts) });
}

/** Parse a `cadre://` URI back into its machine id and filesystem path. */
export function fromCadreUri(resource: URI, opts: PathOptions = {}): { machineId: string; path: string } {
  if (resource.scheme !== CADRE_SCHEME) {
    throw new Error(`not a ${CADRE_SCHEME}: URI: ${resource.toString()}`);
  }
  if (!resource.authority) {
    throw new Error(`${CADRE_SCHEME}: URI carries no machine id: ${resource.toString()}`);
  }
  return { machineId: resource.authority, path: fromUriPath(resource.path, opts) };
}

/**
 * The authority form of a machine id. Lower-case because `URI.toString()`
 * lower-cases the authority and we need the round trip to be exact.
 */
export function toAuthority(machineId: string): string {
  const id = machineId.trim();
  if (!id) throw new Error("machine id must not be empty");
  if (/[/?#]/.test(id)) throw new Error(`machine id must not contain "/", "?" or "#": ${machineId}`);
  return id.toLowerCase();
}

/** Filesystem path -> `URI.path` (always absolute, always forward slashes). */
export function toUriPath(path: string, opts: PathOptions = {}): string {
  const windows = opts.windows ?? usesWindowsPaths(undefined, path);
  // UNC is refused, not mishandled: `normalize()` in src/fs/sandbox.ts collapses
  // the leading "\\\\" of "\\\\server\\share\\x" to a single "/", silently turning
  // the share host into a top-level directory. Supporting UNC means teaching the
  // shared normalizer about it, which is out of scope here; failing loudly beats
  // routing writes to a path that does not exist.
  if (windows && /^[\\/]{2}/.test(path)) {
    throw new Error(`UNC paths are not supported by the cadre:// provider: ${path}`);
  }
  let p = normalize(path);
  if (windows && DRIVE.test(p)) {
    // "C:work" is drive-*relative*; silently promoting it to "C:/work" would
    // address a different file.
    if (p.length > 2 && p[2] !== "/") throw new Error(`path must be absolute: ${path}`);
    // "/c:/work" is what URI.file() produces and what URI.toString() survives.
    p = p[0].toLowerCase() + p.slice(1);
    return "/" + p.replace(/^([a-z]:)\/?/, "$1/");
  }
  if (!p.startsWith("/")) throw new Error(`path must be absolute: ${path}`);
  return p;
}

/**
 * `URI.path` -> filesystem path, in the casing the seam expects.
 *
 * The inference the `windows` default falls back to reads `/c:/...` - the URI form of a drive - as
 * evidence, so a machine that never said what it is still round-trips its own paths. The one case
 * that costs is stated in the module header: a POSIX machine with a top-level directory literally
 * named `c:`, whose daemon is too old to send `pathStyle`, has that directory's case folded.
 */
export function fromUriPath(uriPath: string, opts: PathOptions = {}): string {
  const windows = opts.windows ?? usesWindowsPaths(undefined, uriPath.replace(/^\//, ""));
  let p = uriPath;
  if (windows && /^\/[a-zA-Z]:/.test(p)) {
    // Upper-case the drive: VS Code emits "c:", the daemon reports "C:", and
    // isUnderRoot compares strings.
    p = p.slice(1);
    p = p[0].toUpperCase() + p.slice(1);
  }
  return normalize(p);
}

// ---------------------------------------------------------------------------
// Machine routing
// ---------------------------------------------------------------------------

/** What a `cadre://` authority resolves to. */
export interface MachineFileSystem {
  /** The seam every operation on this machine goes through. */
  fs: FileSystem;
  /**
   * The absolute roots this machine exposes. A resource that is not under one of
   * them is refused with `NoPermissions` - this is where `..` escapes die, since
   * `toUriPath`/`fromUriPath` normalize `..` away first.
   *
   * An empty list exposes nothing. (`isUnderRoot("", p)` is true for every
   * absolute path, so an empty *root string* is skipped rather than trusted.)
   */
  roots: readonly string[];
  /**
   * Whether **this machine** uses Windows path semantics - drive letters and
   * case-folded comparison. It comes from what the machine said about itself
   * (`MachineInfo.pathStyle`, by way of `services.ts`), which is the only party
   * that knows: folding a Linux host's paths because the client runs on Windows
   * would let `/srv/root/secret` pass a check against a root of `/srv/Root`, and
   * *not* folding a Windows host's because the client runs on Linux made its
   * files unopenable altogether (#33).
   *
   * Omitted when the machine has not said - it is not registered in the roster,
   * or its daemon predates the field. The provider then reads the machine's own
   * roots rather than the UI host's OS (see `locateOn`).
   *
   * **What it is not: an authorization input.** In relay mode this arrives inside
   * a `MachineInfo` the relay composes, so a hostile relay could claim `windows`
   * for a POSIX machine and make the fold below admit `/srv/Root/secret` under a
   * root of `/srv/root`. That costs nothing, for the reason the module header
   * gives about symlinks: the check here is *lexical, advisory fast feedback*,
   * and the enforcing boundary is the daemon's own authorizer, which resolves
   * both sides on the machine that actually has the filesystem (D2, decisions
   * §2.3). The same relay could equally rename the machine or claim it can run
   * any vendor; none of that reaches a file, because the daemon refuses.
   *

   * Caveat that cannot be fixed here: `FileSystemProviderCapabilities` is
   * per-scheme, not per-authority, so the *capability* VS Code sees is still the
   * provider-wide one. Mixed fleets will have VS Code comparing some URIs with
   * the wrong case sensitivity even though our own boundary check is right.
   */
  windows?: boolean;
}

/**
 * Resolves an authority to a filesystem. May return `undefined` for an unknown
 * machine and may throw `DaemonUnavailableError` for a machine we cannot reach;
 * both surface as `Unavailable`.
 */
export type MachineResolver = (
  machineId: string,
) => MachineFileSystem | undefined | Promise<MachineFileSystem | undefined>;

/**
 * A resolver backed by a mutable map, for callers that would otherwise write one.
 * Registration is the only place that can catch the case-insensitive machine-id
 * collision the authority encoding implies, so it is checked here.
 */
export class MachineFileSystemRegistry {
  private readonly machines = new Map<string, MachineFileSystem>();
  private readonly ids = new Map<string, string>();

  register(machineId: string, machine: MachineFileSystem): IDisposable {
    const authority = toAuthority(machineId);
    const existing = this.ids.get(authority);
    if (existing !== undefined && existing !== machineId) {
      throw new Error(
        `machine ids "${existing}" and "${machineId}" collide as the same cadre:// authority ` +
          `"${authority}"; machine ids must be unique case-insensitively`,
      );
    }
    this.ids.set(authority, machineId);
    this.machines.set(authority, machine);
    return {
      dispose: () => {
        if (this.machines.get(authority) === machine) {
          this.machines.delete(authority);
          this.ids.delete(authority);
        }
      },
    };
  }

  /** Usable directly as a {@link MachineResolver}. */
  readonly resolve: MachineResolver = (machineId) => this.machines.get(machineId.toLowerCase());
}

// ---------------------------------------------------------------------------
// Error translation
// ---------------------------------------------------------------------------

interface ErrnoRule {
  code: FileSystemProviderErrorCode;
  /** Symbolic errno names, matched exactly against `err.code` or a message prefix. */
  errnos: string[];
  /** Human-readable phrasings, POSIX and Win32, matched as a last resort. */
  phrases?: string[];
  /** `os error N` numbers, which only mean this on the matching platform. */
  posix?: number[];
  win32?: number[];
}

/**
 * The seam throws whatever its backend threw. Under Tauri that is a Rust
 * `std::io::Error` rendered as text ("... (os error 2)") with no `code`
 * property; under Node it is an `Error` with `code: "ENOENT"` and a message that
 * starts with the same token. The resulting mapping mirrors VS Code's own
 * `diskFileSystemProvider`, extended with the quota/size/lock codes the provider
 * API defines.
 */
const ERRNO_RULES: readonly ErrnoRule[] = [
  {
    code: FileSystemProviderErrorCode.FileNotFound,
    errnos: ["ENOENT"],
    phrases: ["no such file or directory", "cannot find the file", "cannot find the path"],
    posix: [2],
    win32: [2, 3],
  },
  {
    code: FileSystemProviderErrorCode.FileExists,
    errnos: ["EEXIST"],
    phrases: ["file exists", "already exists"],
    posix: [17],
    win32: [80, 183],
  },
  {
    code: FileSystemProviderErrorCode.NoPermissions,
    errnos: ["EACCES", "EPERM", "EROFS"],
    phrases: ["permission denied", "access is denied", "read-only file system"],
    posix: [1, 13, 30],
    win32: [5, 19],
  },
  {
    code: FileSystemProviderErrorCode.FileNotADirectory,
    errnos: ["ENOTDIR"],
    phrases: ["not a directory"],
    posix: [20],
    win32: [267],
  },
  {
    code: FileSystemProviderErrorCode.FileIsADirectory,
    errnos: ["EISDIR"],
    phrases: ["is a directory"],
    posix: [21],
  },
  {
    code: FileSystemProviderErrorCode.FileExceedsStorageQuota,
    errnos: ["ENOSPC", "EDQUOT"],
    phrases: ["no space left on device", "disk quota exceeded", "not enough space on the disk"],
    posix: [28, 122],
    win32: [39, 112],
  },
  {
    code: FileSystemProviderErrorCode.FileTooLarge,
    errnos: ["EFBIG"],
    phrases: ["file too large"],
    posix: [27],
  },
  {
    code: FileSystemProviderErrorCode.FileWriteLocked,
    errnos: ["EBUSY", "ETXTBSY"],
    phrases: ["being used by another process", "sharing violation", "text file busy"],
    posix: [16, 26],
    win32: [32, 33],
  },
];

/**
 * Whether VS Code itself would recognize this error's code - which is the only
 * test that matters, since VS Code reads it back with `toFileSystemProviderErrorCode`.
 * Deliberately *not* "has a string `code`": a Node error carries `code: "ENOENT"`,
 * and treating that as already-translated would hand the Explorer a code it does
 * not understand instead of `FileNotFound`.
 */
function isProviderError(err: unknown): err is Error {
  return (
    err instanceof Error &&
    toFileSystemProviderErrorCode(err) !== FileSystemProviderErrorCode.Unknown
  );
}

/** The code of an error we produced, for our own branching. */
function codeOfProviderError(err: unknown): FileSystemProviderErrorCode {
  return toFileSystemProviderErrorCode(err instanceof Error ? err : undefined);
}

/**
 * Translate anything the seam threw into a `FileSystemProviderError`. Without
 * this the Explorer reports every failure identically and "file not found"
 * becomes indistinguishable from "the machine is offline".
 *
 * Signals are consulted strongest-first - `err.code`, then the `ENOENT: ...`
 * message prefix, then the platform's `os error N`, and only then loose phrase
 * matching. Order matters: a phrase search over the whole message would let a
 * *path* decide the code, mapping `EACCES: permission denied, open
 * '/x/enoent/y'` to `FileNotFound`.
 */
export function toProviderError(err: unknown, opts: PathOptions = {}): Error {
  // "There is no daemon" is not an errno. It has to read as unreachable, never as missing: a file
  // that cannot be asked about is not a file that is not there.
  if (err instanceof DaemonUnavailableError) {
    return createFileSystemProviderError(err, FileSystemProviderErrorCode.Unavailable);
  }
  if (isProviderError(err)) return err; // already translated; keep the code
  const error = err instanceof Error ? err : new Error(String(err));

  const rawCode = (err as { code?: unknown } | undefined)?.code;
  const nodeCode = typeof rawCode === "string" ? rawCode.toUpperCase() : "";
  const prefix = /^\s*([A-Z]{4,8})\b/.exec(error.message)?.[1] ?? "";
  const errno = Number(/os error (\d+)/i.exec(error.message)?.[1] ?? NaN);
  const phrases = error.message.toLowerCase();

  /**
   * Which errno table an `os error N` is read against.
   *
   * A number means one thing on Win32 and another on POSIX, so the machine's own answer is used
   * when the caller has it - every call from the provider does, because `locate` resolved the
   * machine first.
   *
   * When it does not (an external caller, or a machine that could not be resolved at all), only
   * numbers that mean **the same thing on both platforms** are read - in practice `2`, which is
   * `FileNotFound` either way. Not the reader's own OS, which is the assumption #33 is about; and
   * not the union of the two tables either, which looks safe because no number appears in two of
   * the rules below but is not: the columns list the numbers we *recognise*, not the numbers that
   * exist, so POSIX `5` (EIO, absent from our POSIX column) would be answered from the Win32
   * column as `NoPermissions`, and Win32 `17` (ERROR_NOT_SAME_DEVICE) as `FileExists`. A confident
   * wrong code is worse than none: the phrase matcher below still runs, and "no such file or
   * directory" is the same sentence on both platforms.
   */
  const matchesErrno = (r: ErrnoRule): boolean =>
    opts.windows === undefined
      ? (r.posix?.includes(errno) ?? false) && (r.win32?.includes(errno) ?? false)
      : ((opts.windows ? r.win32 : r.posix) ?? []).includes(errno);

  const match =
    ERRNO_RULES.find((r) => nodeCode !== "" && r.errnos.includes(nodeCode)) ??
    ERRNO_RULES.find((r) => prefix !== "" && r.errnos.includes(prefix)) ??
    (Number.isNaN(errno) ? undefined : ERRNO_RULES.find(matchesErrno)) ??
    ERRNO_RULES.find((r) => r.phrases?.some((p) => phrases.includes(p)));

  return createFileSystemProviderError(error, match?.code ?? FileSystemProviderErrorCode.Unknown);
}

function providerError(message: string, code: FileSystemProviderErrorCode): Error {
  return createFileSystemProviderError(new Error(message), code);
}

// ---------------------------------------------------------------------------
// Optional seam extensions
// ---------------------------------------------------------------------------

/**
 * @deprecated `FileSystem` itself now carries `mkdir`/`delete`/`rename` (P3
 * widened the seam), so this is a plain alias kept for callers that named it.
 */
export type MutatingFileSystem = FileSystem;

/** `stat` may carry timestamps; a seam that omits them means "unknown", not 0. */
type SeamStat = FileStat;

/**
 * The type says every seam implements the mutating half, but the check stays:
 * `MachineFileSystem.fs` is supplied by callers, some of them JavaScript-shaped
 * fakes and adapters written against the older four-method seam. Failing with
 * `Unavailable` beats a `TypeError` surfacing in the Explorer as nothing at all.
 */
function mutating(fs: FileSystem, op: "mkdir" | "delete" | "rename"): FileSystem {
  if (typeof (fs as Partial<FileSystem>)[op] !== "function") {
    throw providerError(
      `this filesystem does not support ${op}()`,
      FileSystemProviderErrorCode.Unavailable,
    );
  }
  return fs;
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export interface CadreFileSystemProviderOptions extends PathOptions {
  /** Routes an authority to a filesystem. */
  resolve: MachineResolver;
}

interface Located {
  machineId: string;
  machine: MachineFileSystem;
  fs: FileSystem;
  path: string;
  /** This machine's path semantics, not necessarily the UI host's. */
  windows: boolean;
  /** The canonical URI, re-emitted in change events so identities cannot fork. */
  uri: URI;
}

export class CadreFileSystemProvider implements IFileSystemProviderWithFileReadWriteCapability {
  private readonly resolveMachine: MachineResolver;
  private readonly windows: boolean;

  private readonly _onDidChangeFile = new Emitter<readonly IFileChange[]>();
  readonly onDidChangeFile: Event<readonly IFileChange[]> = this._onDidChangeFile.event;

  // Capabilities never change for this provider, but the member is required.
  private readonly _onDidChangeCapabilities = new Emitter<void>();
  readonly onDidChangeCapabilities: Event<void> = this._onDidChangeCapabilities.event;

  readonly capabilities: FileSystemProviderCapabilities;

  /**
   * @param options.windows - **Only** the page-wide `PathCaseSensitive` capability bit, which VS
   * Code asks per *scheme* and so cannot be answered per machine. Every path conversion and every
   * root check is answered per machine (`MachineFileSystem.windows`); this is what is left over,
   * and defaulting it to the UI host is the least-wrong page-wide answer rather than a decision
   * about any particular machine.
   */
  constructor(options: CadreFileSystemProviderOptions) {
    this.resolveMachine = options.resolve;
    this.windows = options.windows ?? detectWindows();
    this.capabilities =
      FileSystemProviderCapabilities.FileReadWrite |
      (this.windows ? 0 : FileSystemProviderCapabilities.PathCaseSensitive);
  }

  dispose(): void {
    this._onDidChangeFile.dispose();
    this._onDidChangeCapabilities.dispose();
  }

  /**
   * No watcher exists. The protocol carries no watch operation, so this returns an
   * inert disposable and the tree does not refresh on external writes. Deliberate
   * and scoped: a real watcher is follow-up work (and would have to be a daemon
   * event, now that the daemon owns the filesystem), and every change *we* make is
   * reported through `onDidChangeFile` below.
   */
  watch(): IDisposable {
    return { dispose: () => {} };
  }

  // -- routing ---------------------------------------------------------------

  private async locate(resource: URI): Promise<Located> {
    if (resource.scheme !== CADRE_SCHEME || !resource.authority) {
      throw providerError(
        `not a routable ${CADRE_SCHEME}:// resource: ${resource.toString()}`,
        FileSystemProviderErrorCode.Unavailable,
      );
    }
    const machineId = resource.authority;

    let machine: MachineFileSystem | undefined;
    try {
      machine = await this.resolveMachine(machineId);
    } catch (err) {
      // No machine resolved, so no path rules to read the failure against: `toProviderError`
      // consults both errno tables rather than assuming this client's.
      throw toProviderError(err);
    }
    if (!machine) {
      throw providerError(
        `no filesystem is registered for machine "${machineId}"`,
        FileSystemProviderErrorCode.Unavailable,
      );
    }
    return this.locateOn(machine, machineId, resource);
  }

  /**
   * The half of `locate` that does not consult the resolver, so a two-resource
   * operation can validate both ends against the *same* `MachineFileSystem`.
   * Resolving twice would let a registration change between the awaits hand one
   * filesystem a path that was only ever checked against another's roots.
   */
  private locateOn(machine: MachineFileSystem, machineId: string, resource: URI): Located {
    // Path semantics come from the addressed machine, and when it did not say, from its **roots** -
    // never from `this.windows`, which is the UI host's and is now only the capability bit.
    //
    // The roots rather than the resource, and the difference is not cosmetic. A URI path is a lossy
    // form: `toUriPath` turns the Windows path `C:/work` into `/c:/work`, which is also exactly how
    // a POSIX machine's top-level directory named `c:` is spelled - so inferring from the resource
    // answers "windows" for both, and the POSIX machine's own root (`/c:/work`, which registration
    // read as POSIX) then matches nothing and every file under it is refused. The roots are held in
    // filesystem form, the same form the registration inferred from, so the two agree by
    // construction. A machine with no roots admits nothing anyway, and falls back to the resource.
    const windows = machine.windows ?? this.inferFromRoots(machine.roots, resource);
    const fold = (p: string) => (windows ? p.toLowerCase() : p);

    let path: string;
    let uri: URI;
    try {
      path = fromUriPath(resource.path, { windows });
      uri = toCadreUri(machineId, path, { windows });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw providerError(message, FileSystemProviderErrorCode.Unavailable);
    }

    const probe = fold(path);
    const allowed = machine.roots.some((root) => {
      const r = fold(normalize(root));
      return r !== "" && isUnderRoot(r, probe);
    });
    if (!allowed) {
      throw providerError(
        `path is outside every root of machine "${machineId}": ${path}`,
        FileSystemProviderErrorCode.NoPermissions,
      );
    }

    return { machineId, machine, fs: machine.fs, path, windows, uri };
  }

  /**
   * The path rules a machine's own roots imply, for a machine that has not said.
   *
   * Any root is evidence, and one is enough: they are all on one machine, so they cannot disagree
   * about the machine. An empty (or unusable) root list leaves nothing to read, and the resource is
   * the last resort - it admits no path either way, so this only decides the shape of the refusal.
   */
  private inferFromRoots(roots: readonly string[], resource: URI): boolean {
    for (const root of roots) {
      const normalized = normalize(root);
      if (normalized === "") continue;
      return usesWindowsPaths(undefined, normalized);
    }
    return usesWindowsPaths(undefined, resource.path.replace(/^\//, ""));
  }

  private async run<T>(fn: () => Promise<T>, windows?: boolean): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      throw toProviderError(err, { windows });
    }
  }

  private fire(...changes: IFileChange[]): void {
    this._onDidChangeFile.fire(changes);
  }

  /** A plugin created a file through the daemon; notify the registered filesystem. */
  async notifyCreated(resource: URI): Promise<void> {
    const { uri } = await this.locate(resource);
    this.fire({ type: FileChangeType.ADDED, resource: uri });
  }

  // -- reads -----------------------------------------------------------------

  async stat(resource: URI): Promise<IStat> {
    const { fs, path, windows } = await this.locate(resource);
    const s: SeamStat = await this.run(() => fs.stat(path), windows);
    return {
      type: s.isDir ? FileType.Directory : FileType.File,
      size: s.size,
      mtime: s.mtime ?? 0,
      ctime: s.ctime ?? 0,
    };
  }

  async readdir(resource: URI): Promise<[string, FileType][]> {
    const { fs, path, windows } = await this.locate(resource);
    const entries = await this.run(() => fs.readDir(path), windows);
    return entries.map((e) => [e.name, e.isDir ? FileType.Directory : FileType.File]);
  }

  /**
   * The file's bytes.
   *
   * Prefers the seam's `readFileBytes` when it has one, and that is not a micro-optimisation: the
   * text path decodes UTF-8 strictly and **refuses** anything that is not, which is right for a
   * file that will be edited and written back, and wrong for a PNG a markdown preview wants to
   * draw. A seam without `readFileBytes` keeps the old behaviour exactly, including the refusal.
   *
   * ## What that costs, stated rather than discovered later
   *
   * The strict decode was doing two jobs and only one of them is replaced.
   *
   * - **Binary files still cannot be edited as text.** VS Code's own `ITextFileService` sniffs the
   *   bytes and throws "File seems to be binary and cannot be opened as text" before any model
   *   exists. Measured, not assumed - `e2e/workbench.spec.ts` opens the fixture PNG and asserts
   *   that rejection, because it is now the *only* thing standing between a user and a buffer full
   *   of replacement characters.
   * - **A mostly-text file with a stray invalid byte is no longer refused.** A `.md` containing one
   *   lone `0x80` used to fail `EILSEQ`; it now opens, that byte renders as `U+FFFD`, and saving
   *   writes the replacement character over it. That is a real regression in strictness and it is
   *   the price of local images. It is also exactly what VS Code does with the same file on local
   *   disk, so it is a loss of a guarantee we had rather than of one a user would expect.
   *
   * Writes are untouched: {@link writeFile} still refuses bytes that are not UTF-8, so the seam
   * cannot be made to carry arbitrary bytes in the other direction.
   */
  async readFile(resource: URI): Promise<Uint8Array> {
    const { fs, path, windows } = await this.locate(resource);
    const bytes = fs.readFileBytes;
    try {
      if (typeof bytes === "function") return await bytes.call(fs, path);
      return new TextEncoder().encode(await fs.readFile(path));
    } catch (err) {
      throw await this.explainReadFailure(err, fs, path, windows);
    }
  }

  /**
   * Reading a *directory* fails with the OS's generic access error - EISDIR on
   * POSIX but plain "access is denied" on Windows - so the raw translation would
   * tell the Explorer "no permissions" for something it can see is a folder. One
   * extra stat, on the failure path only, turns that into `FileIsADirectory`.
   */
  private async explainReadFailure(
    err: unknown,
    fs: FileSystem,
    path: string,
    windows: boolean,
  ): Promise<Error> {
    const translated = toProviderError(err, { windows });
    const code = codeOfProviderError(translated);
    if (code === FileSystemProviderErrorCode.NoPermissions || code === FileSystemProviderErrorCode.Unknown) {
      try {
        if ((await fs.stat(path)).isDir) {
          return providerError(`path is a directory: ${path}`, FileSystemProviderErrorCode.FileIsADirectory);
        }
      } catch {
        // The stat failed too; the original error is the more informative one.
      }
    }
    return translated;
  }

  // -- writes ----------------------------------------------------------------

  async writeFile(resource: URI, content: Uint8Array, opts: IFileWriteOptions): Promise<void> {
    const { fs, path, uri, windows } = await this.locate(resource);

    // `create`/`overwrite` are enforced by checking first and writing after: the
    // seam has no exclusive-create, so a file appearing between the two loses the
    // race. Unavoidable without a new seam operation; noted rather than hidden.
    const existing = await this.statOrUndefined(fs, path, windows);
    if (!existing && !opts.create) {
      throw providerError(`file does not exist: ${path}`, FileSystemProviderErrorCode.FileNotFound);
    }
    if (existing && !opts.overwrite) {
      throw providerError(`file already exists: ${path}`, FileSystemProviderErrorCode.FileExists);
    }
    if (existing?.isDir) {
      throw providerError(`path is a directory: ${path}`, FileSystemProviderErrorCode.FileIsADirectory);
    }

    // Strict UTF-8: the seam is string-based, so bytes that are not UTF-8 cannot
    // be represented. Refusing beats writing mojibake into the user's file.
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(content);
    } catch {
      throw providerError(
        `refusing to write ${path}: contents are not valid UTF-8 and this provider is text-only`,
        FileSystemProviderErrorCode.Unknown,
      );
    }

    await this.run(() => fs.writeFile(path, text), windows);
    this.fire({ type: existing ? FileChangeType.UPDATED : FileChangeType.ADDED, resource: uri });
  }

  async mkdir(resource: URI): Promise<void> {
    const { fs, path, uri, windows } = await this.locate(resource);
    await this.run(() => mutating(fs, "mkdir").mkdir(path), windows);
    this.fire({ type: FileChangeType.ADDED, resource: uri });
  }

  async delete(resource: URI, opts: IFileDeleteOptions): Promise<void> {
    const { fs, path, uri, windows } = await this.locate(resource);
    const target = await this.statOrUndefined(fs, path, windows);
    if (!target) {
      throw providerError(`file does not exist: ${path}`, FileSystemProviderErrorCode.FileNotFound);
    }
    if (target.isDir && !opts.recursive) {
      const children = await this.run(() => fs.readDir(path), windows);
      if (children.length > 0) {
        // There is no ENOTEMPTY in FileSystemProviderErrorCode; VS Code's own
        // disk provider also falls through to Unknown for it.
        throw providerError(
          `directory is not empty: ${path}`,
          FileSystemProviderErrorCode.Unknown,
        );
      }
    }
    // `useTrash` is ignored: we do not advertise the Trash capability, so VS Code
    // does not ask for it.
    await this.run(() => mutating(fs, "delete").delete(path, { recursive: opts.recursive }), windows);
    this.fire({ type: FileChangeType.DELETED, resource: uri });
  }

  async rename(from: URI, to: URI, opts: IFileOverwriteOptions): Promise<void> {
    if (from.authority.toLowerCase() !== to.authority.toLowerCase()) {
      throw providerError(
        `cannot rename across machines: ${from.toString()} -> ${to.toString()}`,
        FileSystemProviderErrorCode.Unavailable,
      );
    }
    // One resolve, two validations: see locateOn.
    const source = await this.locate(from);
    const target = this.locateOn(source.machine, source.machineId, to);
    const { fs, windows } = source;

    if (!(await this.statOrUndefined(fs, source.path, windows))) {
      throw providerError(`file does not exist: ${source.path}`, FileSystemProviderErrorCode.FileNotFound);
    }
    const existingTarget = await this.statOrUndefined(fs, target.path, windows);
    // A case-only rename on a case-insensitive filesystem stats the *source*, so
    // treating that as a conflict would make "foo.ts" -> "Foo.ts" impossible.
    // VS Code's file service deliberately lets this reach the provider - it sets
    // `isSameResourceWithDifferentPathCase` and skips its own exists check - so
    // the provider has to allow it too.
    const caseOnly =
      windows && source.path !== target.path && source.path.toLowerCase() === target.path.toLowerCase();
    if (existingTarget && !opts.overwrite && !caseOnly) {
      throw providerError(`file already exists: ${target.path}`, FileSystemProviderErrorCode.FileExists);
    }

    await this.run(
      () => mutating(fs, "rename").rename(source.path, target.path, { overwrite: opts.overwrite }),
      windows,
    );
    this.fire(
      { type: FileChangeType.DELETED, resource: source.uri },
      {
        type: existingTarget && !caseOnly ? FileChangeType.UPDATED : FileChangeType.ADDED,
        resource: target.uri,
      },
    );
  }

  /** `stat` that answers "missing" instead of throwing; anything else propagates. */
  private async statOrUndefined(
    fs: FileSystem,
    path: string,
    windows?: boolean,
  ): Promise<SeamStat | undefined> {
    try {
      return await fs.stat(path);
    } catch (err) {
      const translated = toProviderError(err, { windows });
      if (codeOfProviderError(translated) === FileSystemProviderErrorCode.FileNotFound) {
        return undefined;
      }
      throw translated;
    }
  }
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

/**
 * Install the provider for the `cadre://` scheme.
 *
 * The import is lazy for the same reason every VS Code import in
 * `services.ts` is: those packages ship CSS that only Vite's `?inline` plugin
 * can load, and a static import would reach any jsdom test that transitively
 * imports this module.
 *
 * Must be called **before** `initialize()` - `registerCustomProvider` calls
 * `checkServicesNotInitialized()` and throws afterwards.
 */
export async function registerCadreFileSystemProvider(
  provider: CadreFileSystemProvider,
): Promise<void> {
  const { registerCustomProvider } = await import("@codingame/monaco-vscode-files-service-override");
  registerCustomProvider(CADRE_SCHEME, provider);
}
