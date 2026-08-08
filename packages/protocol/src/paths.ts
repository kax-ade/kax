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

/**
 * Collapse `.`/`..`/duplicate separators and convert `\` to `/`. Leading `..` segments survive,
 * because a relative path that climbs above its own base cannot be resolved without knowing the
 * base — and silently dropping them would turn an escape into an innocuous-looking path.
 */
export function normalizePath(p: string): string {
  const slashed = p.replace(/\\/g, "/");
  const isAbs = /^([a-zA-Z]:)?\//.test(slashed);
  const drive = /^[a-zA-Z]:/.exec(slashed)?.[0] ?? "";
  const body = drive ? slashed.slice(drive.length) : slashed;
  const out: string[] = [];
  for (const seg of body.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (out.length === 0) { out.push(".."); } else if (out[out.length - 1] === "..") { out.push(".."); } else { out.pop(); }
    } else {
      out.push(seg);
    }
  }
  return drive + (isAbs ? "/" : "") + out.join("/");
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
