/**
 * Pure path sandboxing: normalise a path and decide whether it stays inside a root.
 *
 * This is the *shared* home for the check `packages/client/src/fs/sandbox.ts` introduced. D2
 * ("remote filesystem access is authorized by root + existing share role") makes the daemon's copy
 * the enforcing one and the client's advisory, and two implementations of a boundary check are two
 * places for the boundary to differ — so the logic lives here, in the package both sides already
 * depend on, rather than being reimplemented per side.
 *
 * Deliberately free of `node:path`: `@cadre/protocol` is imported by a browser bundle, and the rule
 * has to give the same answer on both sides of the wire regardless of which platform is asking.
 * Everything operates on forward-slash strings; a Windows drive letter is preserved verbatim.
 *
 * **What this is not.** It is a *textual* containment test. A symlink inside a root that points
 * outside it still passes, because no syscall is involved. The daemon resolves symlinks separately
 * (see `packages/daemon/src/fs/authorizer.ts`); a caller that skips that step gets containment of
 * names, not of bytes.
 */

import { z } from "./zod.js";

/**
 * Which path rules a **machine** uses — the wire vocabulary for the one fact about an OS that a
 * peer holding its paths has to know.
 *
 * Two values because two rules exist, not because two families of OS do: `windows` means a leading
 * `C:` is a drive rather than a directory and comparison folds case; `posix` means neither. macOS
 * and Linux are both `posix` here even though a default macOS volume is case-insensitive, because
 * the case-insensitivity of a *filesystem* is not the case-insensitivity of a *path syntax* — and
 * folding on a case-sensitive volume would let `/srv/Root/secret` pass a root check for `/srv/root`
 * (the reasoning `packages/client/src/workbench/fsProvider.ts` records at length).
 *
 * It lives here, beside {@link normalizePath}, rather than in `binding.ts` with the capability
 * advertisement: what it describes is a *path rule*, and the functions that consume it are the ones
 * in this file. `binding.ts` answers "what can this machine run"; this answers "how do I read what
 * it told me".
 *
 * Carried on `daemon.info.result` (local), `uplink.hello` (daemon -> relay) and `MachineInfo`
 * (relay -> client), which is every message a client learns about a machine from.
 */
export const PathStyle = z.enum(["windows", "posix"]);
export type PathStyle = z.infer<typeof PathStyle>;

/**
 * The optional wire field, spelled once and shared by the three messages that carry it.
 *
 * **Optional, and `undefined` means "this peer did not say" — never "posix".** A daemon older than
 * this field omits it, and a client that read the silence as its own platform is precisely the bug
 * this field exists to end (#33): a Linux client would decide a Windows machine's `C:/work` was not
 * absolute and refuse to open it. {@link usesWindowsPaths} is where the absent case is answered,
 * once, by looking at the path instead of at the reader.
 *
 * `.catch(undefined)` rather than a bare `.optional()`: an enum is a closed set on the wire, so a
 * value added later — by a newer peer talking to this one — would otherwise fail the *whole*
 * message's parse and take a machine's whole row with it. Degrading an unrecognised style to
 * "unknown" keeps the additive rule (decisions §8) true in the direction that is easy to forget:
 * new daemon, old client.
 *
 * **The fallback does not travel into the JSON Schema artifact**, which has no keyword for it, so
 * a generated peer has to port it by hand or diverge from this package on the same bytes (#108).
 * The Rust types do (`crates/cadre-protocol`: `OPEN_ENUMS` names this schema, and every field
 * referencing it degrades to `None`); the Go runner validates and cannot, and skips the
 * `vectors/path-style.json` cases for that reason. So a second fallback added anywhere else is
 * not a local decision: `schema/portability.test.ts` compares the set of catching schemas against
 * the generator's list, and one without the other is a failing test rather than a silent
 * asymmetry.
 */
export const PathStyleField = PathStyle.optional().catch(undefined);

/**
 * The path style of a Node `process.platform` string.
 *
 * Takes the platform rather than reading it, so this stays usable from the browser bundle that
 * imports this package — and so the one caller that is not a daemon (a test) can state the platform
 * it means instead of the one it runs on.
 */
export function pathStyleForPlatform(platform: string): PathStyle {
  return platform === "win32" ? "windows" : "posix";
}

/**
 * What a path says about its own machine, for when the machine did not say.
 *
 * Only ever a fallback (see {@link usesWindowsPaths}), and deliberately conservative: a drive
 * letter, a UNC prefix or a backslash are things a POSIX absolute path cannot begin with, so
 * answering `windows` for them is reading evidence rather than guessing. Everything else is
 * `posix`, which is also what an empty or relative path gets — the callers that care about
 * absoluteness reject those on their own terms and must keep doing so.
 *
 * The one case it gets wrong is the one that cannot be got right without the field: a POSIX machine
 * with a top-level directory literally named `c:`. That directory is unaddressable-as-typed from a
 * client whose daemon predates this field; with the field present it is addressed correctly, which
 * is the whole reason the field exists rather than this function alone.
 */
export function inferPathStyle(path: string): PathStyle {
  return /^[a-zA-Z]:/.test(path) || /^[\\/]{2}/.test(path) || path.includes("\\") ? "windows" : "posix";
}

/**
 * Should Windows path rules be applied to this path?
 *
 * The single place the "absent" case is decided, so it is one stated behaviour rather than one per
 * caller: **the machine's own answer when it gave one, the path's shape when it did not.** What it
 * is never allowed to be is the reader's platform.
 */
export function usesWindowsPaths(style: PathStyle | undefined, path: string): boolean {
  return (style ?? inferPathStyle(path)) === "windows";
}

/**
 * Collapse dot segments and duplicate separators. Absolute paths stop at their root.
 * Leading parent segments are retained for relative and drive-relative paths.
 */
export function normalizePath(p: string, style?: PathStyle): string {
  const slashed = p.replace(/\\/g, "/");
  const drive = style === "posix" ? "" : /^[a-zA-Z]:/.exec(slashed)?.[0] ?? "";
  const body = drive ? slashed.slice(drive.length) : slashed;
  const isAbs = body.startsWith("/");
  const parts = body.split("/").filter(Boolean);
  const [server, share] = parts;
  const unc = style !== "posix" && !drive && /^\/\/[^/]/.test(body)
    && server !== undefined && server !== "." && server !== ".." && server !== "?"
    && share !== undefined && share !== "." && share !== "..";
  const rootLength = unc ? 2 : 0;
  const out = parts.slice(0, rootLength);
  for (const seg of parts.slice(rootLength)) {
    if (seg === ".") continue;
    if (seg === "..") {
      if (out.length > rootLength && out.at(-1) !== "..") out.pop();
      else if (!isAbs) out.push("..");
    } else {
      out.push(seg);
    }
  }
  return drive + (unc ? "//" : isAbs ? "/" : "") + out.join("/");
}

/**
 * True when `path` is `root` itself or lies beneath it.
 *
 * The separator is appended before the prefix test on purpose: a bare `startsWith` would accept
 * `/srv/project-secrets` as being under `/srv/project`.
 */
export function isUnderRoot(root: string, path: string): boolean {
  const r = normalizePath(root);
  const p = normalizePath(path);
  if (r.startsWith("//") !== p.startsWith("//")) return false;
  return p === r || p.startsWith(r.endsWith("/") ? r : r + "/");
}

/** {@link isUnderRoot} as an assertion, returning the normalised path. */
export function assertUnderRoot(root: string, path: string): string {
  const p = normalizePath(path);
  if (!isUnderRoot(root, p)) {
    throw new Error(`path escapes root: ${path}`);
  }
  return p;
}
