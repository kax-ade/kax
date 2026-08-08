/**
 * Session routing for a filesystem path.
 *
 * **Status after the views-mode cutover, stated plainly:** `RoutableSession` is
 * live - it is the shape `setSessionSource` supplies, and `services.ts` reads it
 * to register workspace roots. `resolveTarget` is **not currently called**. It
 * existed for the dock's `openEditor` bridge, which the cutover deleted (VS Code
 * opens editors itself, and resources are addressed as `cadre://<machineId>/…`
 * rather than `file:`). The design doc retains this module, and the function is a
 * pure, tested "which session owns this path" rule that a reveal-in-explorer
 * affordance would want, so it is kept rather than re-derived later - but it is
 * dead weight today and should be deleted if nothing claims it.
 */

import { isUnderRoot, normalize } from "../fs/sandbox.js";

export interface RoutableSession {
  sessionId: string;
  cwd: string;
  machineId: string;
}

export interface ResolveOpts {
  sessions: RoutableSession[];
  localMachineId: string;
  /** Windows and macOS compare paths case-insensitively; Linux does not. */
  caseInsensitive: boolean;
}

export interface Target {
  sessionId: string;
  path: string;
}

/** Parse a URI string to a normalized filesystem path, or undefined if unroutable. */
function fsPathOf(uri: string, caseInsensitive: boolean): string | undefined {
  // Only real files live on disk. untitled:, vscode-userdata:, extension and
  // virtual URIs have no path we could hand to DockController.
  if (!uri.startsWith("file:")) return undefined;
  let p: string;
  try {
    p = decodeURIComponent(new URL(uri).pathname);
  } catch {
    return undefined;
  }
  // "/C:/x" -> "C:/x"
  if (/^\/[a-zA-Z]:/.test(p)) p = p.slice(1);
  p = normalize(p);
  // VS Code emits both "c:/" and "C:/" for the same file. Upper-casing the drive
  // gives one path per file so panel ids and dirty state cannot fork. Only safe
  // where the platform folds case anyway - on a case-sensitive filesystem a
  // drive letter is just a directory name and must be left alone.
  if (caseInsensitive) p = p.replace(/^[a-z]:/, (d) => d.toUpperCase());
  return p;
}

export function resolveTarget(uri: string, opts: ResolveOpts): Target | undefined {
  const path = fsPathOf(uri, opts.caseInsensitive);
  if (!path) return undefined;

  const fold = (s: string) => (opts.caseInsensitive ? s.toLowerCase() : s);
  const probe = fold(path);

  let best: { session: RoutableSession; len: number } | undefined;
  for (const session of opts.sessions) {
    if (session.machineId !== opts.localMachineId) continue;
    const root = fold(normalize(session.cwd));
    // isUnderRoot("", p) is true for any absolute path, so a session with no cwd
    // would capture every file in the workspace. Skip it instead.
    if (!root) continue;
    // isUnderRoot does a real path-boundary check, so /work/repo2 does not
    // match a /work/repo root.
    if (!isUnderRoot(root, probe)) continue;
    if (!best || root.length > best.len) best = { session, len: root.length };
  }

  if (!best) return undefined;
  return { sessionId: best.session.sessionId, path };
}
