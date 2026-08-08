import { lstat as nodeLstat, realpath as nodeRealpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { isUnderRoot, normalizePath, type FsDenialReason, type FsErrorMsg, type Role } from "@cadre/protocol";
import type { CallerIdentity } from "@cadre/transport";

/**
 * # Daemon-side filesystem authorization (D2)
 *
 * The enforcing copy of the check. `packages/client/src/fs/sandbox.ts` keeps its own for fast
 * feedback, but that one is **advisory**: it runs in a webview that a compromise owns, and it has
 * no idea who the requester is. This one runs where the files are.
 *
 * Three rules, in order:
 *
 * 1. **Grants are roots, never paths.** A project, a checkout, a worktree, a session cwd. There is
 *    no way to grant `/etc/passwd` and no way to grant `**`.
 * 2. **Deny by default.** A path under no granted root is refused — including when no policy is
 *    configured at all, which is why {@link FsManager} without an authorizer answers every
 *    root-scoped operation with `no-policy` rather than serving it.
 * 3. **Roles decide read versus write**, and they are the roles that already exist. `observer`
 *    (the relay's `viewer`) reads; `collaborator` and `owner` (`member` and above) write. No
 *    second ACL: a filesystem-specific permission list would be a second permission system to keep
 *    coherent with the first, and per-request approval would mean a prompt per directory
 *    expansion (decisions doc §2.3).
 *
 * Refusals are decided **before any syscall**. That is what makes "outside every root" indis-
 * tinguishable from "outside every root and also absent": the daemon never looked. It also keeps
 * a refusal distinguishable from a miss in the other direction — a denial carries `EACCES` plus a
 * `denied` reason, never `ENOENT`.
 *
 * ## Known limit: check-then-use
 *
 * The decision resolves a *path* and the operation then reopens it. Between the two, someone who
 * can already write inside a granted root could replace a directory with a link and redirect the
 * syscall out of it. Closing that properly needs `openat`/`O_NOFOLLOW`, which Node does not expose
 * and Windows does not have. It is bounded rather than open: performing the swap requires write
 * access inside a root, which a read-only role does not have, so it cannot escalate a viewer — it
 * can only let a writer write somewhere it was already able to reach through the same link on its
 * next request. Where it can be narrowed cheaply it is: `readFile` stats and reads *one* open file
 * handle, so its own size check and content cannot disagree.
 */

export type FsAccess = "read" | "write";

export type FsRootKind = "project" | "worktree" | "checkout" | "session" | "other";

/** One grant. `path` is absolute on the daemon's own machine — remote sessions have no local
 *  filesystem, so a daemon only ever grants its own. */
export interface FsRootGrant {
  id: string;
  kind: FsRootKind;
  path: string;
  /** Display label for a scoped `fs.roots` listing. Defaults to the path's basename. */
  name?: string;
}

/** What the authorizer knows about a caller: the connection it arrived on, and the identity that
 *  connection asserted (relay-stamped over the relay, `client.hello` on a loopback socket). */
export interface FsRequester {
  connectionId: string;
  identity?: CallerIdentity;
}

/** Resolve a requester to one of the existing roles. `undefined` means "no role" — deny. */
export type FsRoleResolver = (requester: FsRequester) => Role | undefined;

export interface FsAuthorizerDeps {
  /** Every root granted right now. Re-read per request: a project added mid-session is usable
   *  immediately, and one removed stops being usable immediately. */
  roots: () => FsRootGrant[] | Promise<FsRootGrant[]>;
  /**
   * The caller's role. **Required, and deliberately so.** A default here would be a security
   * decision made by omission: whichever way it defaulted, some composition root would get a
   * policy it never stated. {@link localOwnerRoleResolver} is the answer for a daemon that is
   * shared over the relay, and `() => "owner"` is the explicit way to say "single user, no
   * sharing".
   */
  roleFor: FsRoleResolver;
  /**
   * Follow links before deciding. Default **true**: without it containment is textual, and a
   * symlink planted inside a root is a hole straight out of it. Turn it off only where the cost of
   * two `realpath` calls per operation is measured to matter and links are known absent.
   */
  resolveSymlinks?: boolean;
  /** Injectable for tests. */
  realpath?: (path: string) => Promise<string>;
  /** Injectable for tests. Used only to tell "this name does not exist" from "this name exists and
   *  will not resolve", which are opposite answers for a boundary check. */
  exists?: (path: string) => Promise<boolean>;
}

export type FsDecision =
  | { allowed: true; root: FsRootGrant; path: string }
  | { allowed: false; reason: FsDenialReason; message: string };

/** Roles that may modify the filesystem. `observer` is the relay's `viewer`: read-only. */
export function canWrite(role: Role | undefined): boolean {
  return role === "owner" || role === "collaborator";
}

/**
 * The default mapping for a daemon that is shared over the relay.
 *
 * A connection that did not arrive over a relay uplink is the machine's own user — it reached a
 * loopback socket, and on a daemon started with `requireToken` it also read a file only that user
 * can read. It gets `owner`. Everything else is a relay principal whose id the relay stamped, and
 * its role is whatever the machine-level share said (`SessionManager.machineRoleFor`), with no
 * fallback: an unknown remote principal has no role and therefore no filesystem access.
 *
 * The `relay:` prefix is the same one `RelayForwarder.replyContextFor` mints; it cannot be spoofed
 * by a client, because the connection id is assigned by whichever transport accepted the socket.
 */
export function isRelayConnection(connectionId: string): boolean {
  return connectionId.startsWith("relay:");
}

export function localOwnerRoleResolver(
  machineRoleFor: (userId: string) => Role | undefined,
): FsRoleResolver {
  return (requester) => {
    if (!isRelayConnection(requester.connectionId)) return "owner";
    const userId = requester.identity?.userId;
    if (userId === undefined) return undefined;
    return machineRoleFor(userId);
  };
}

/** Fixed text, so a denial reveals nothing about what is or is not there. */
const DENIAL_MESSAGE: Record<FsDenialReason, string> = {
  "outside-roots": "path is not inside any root granted to this caller",
  "symlink-escape": "path is not inside any root granted to this caller",
  "read-only-role": "this caller's role is read-only",
  "no-role": "this caller has no role on this machine",
  "no-policy": "this daemon has no filesystem policy configured",
  "no-binary-channel": "this transport cannot carry file content",
  "too-large": "payload exceeds this daemon's limit",
  "too-many-requests": "too many bulk transfers in flight for this caller",
  "incomplete": "the content of this write never arrived in full",
};

/**
 * `symlink-escape` deliberately shares `outside-roots`' wording. The distinction is real and worth
 * having in the reason code for logs, but spelling it out in the message would tell a caller that
 * a link exists at a path it is not allowed to see.
 */
export function fsDenial(reason: FsDenialReason, path?: string, code = "EACCES"): FsErrorMsg {
  return {
    code,
    message: DENIAL_MESSAGE[reason],
    denied: reason,
    ...(path === undefined ? {} : { path }),
  };
}

export class FsAuthorizer {
  private readonly rootsOf: FsAuthorizerDeps["roots"];
  private readonly roleFor: FsRoleResolver;
  private readonly resolveSymlinks: boolean;
  private readonly realpath: (path: string) => Promise<string>;
  private readonly exists: (path: string) => Promise<boolean>;

  constructor(deps: FsAuthorizerDeps) {
    this.rootsOf = deps.roots;
    this.roleFor = deps.roleFor;
    this.resolveSymlinks = deps.resolveSymlinks ?? true;
    this.realpath = deps.realpath ?? ((p) => nodeRealpath(p));
    this.exists = deps.exists ?? (async (p) => {
      try { await nodeLstat(p); return true; } catch { return false; }
    });
  }

  /** The caller's role, for callers that need it before choosing an operation. */
  roleOf(requester: FsRequester): Role | undefined {
    return this.roleFor(requester);
  }

  /** The roots this caller may see. An `owner` sees every grant; so does everyone else — the
   *  grants *are* the sharing boundary, and a machine-level share covers all of them. */
  async rootsFor(requester: FsRequester): Promise<FsRootGrant[]> {
    if (this.roleFor(requester) === undefined) return [];
    return [...(await this.rootsOf())];
  }

  /**
   * Decide one path.
   *
   * Order matters and is deliberate: role first (a caller with no role learns nothing about which
   * roots exist), then containment against the *textual* normalisation, then link resolution, then
   * the read/write split. Every branch returns before touching the filesystem except the link
   * resolution, which only runs for a path already proven to be inside a root.
   */
  async authorize(requester: FsRequester, path: string, access: FsAccess): Promise<FsDecision> {
    const role = this.roleFor(requester);
    if (role === undefined) return denied("no-role");

    const absolute = resolve(path);
    const roots = await this.rootsOf();
    if (roots.length === 0) return denied("outside-roots");

    const match = roots.find((root) => isUnderRoot(root.path, absolute));
    if (!match) return denied("outside-roots");

    if (this.resolveSymlinks && !(await this.realContains(match, absolute))) {
      return denied("symlink-escape");
    }
    if (access === "write" && !canWrite(role)) return denied("read-only-role");
    return { allowed: true, root: match, path: absolute };
  }

  /**
   * Re-run containment on the *resolved* paths.
   *
   * Both sides are resolved, not just the target: a root that is itself a link (`/tmp` on macOS,
   * a junction on Windows) would otherwise fail its own check. A path that does not exist yet —
   * the target of a `writeFile` or a `mkdir` — resolves through its nearest existing ancestor, so
   * a new file inside a root is allowed while a new file inside a *link out of* the root is not.
   */
  private async realContains(root: FsRootGrant, absolute: string): Promise<boolean> {
    const realRoot = await this.realOrAncestor(resolve(root.path));
    const realPath = await this.realOrAncestor(absolute);
    // `null` is "exists and will not resolve" — fail closed rather than guess.
    if (realRoot === null || realPath === null) return false;
    return isUnderRoot(normalizePath(realRoot), normalizePath(realPath));
  }

  /**
   * `realpath` of the longest existing prefix, with the missing tail re-appended verbatim, or
   * `null` when a component exists but will not resolve.
   *
   * That distinction is the whole point. `realpath` fails for two very different reasons: the name
   * is not there, or the name *is* there and does not resolve — a broken link being the usual
   * case. Treating the second like the first is an escape: for `root/link -> /outside/absent`,
   * `realpath(root/link)` fails, and "assume a missing component" would re-append `link` and
   * conclude the path is inside the root. A `writeFile` would then follow the link and create
   * `/outside/absent`. So a name that exists and will not resolve is refused, which also removes
   * the existence oracle the two behaviours would otherwise form.
   */
  private async realOrAncestor(path: string): Promise<string | null> {
    const tail: string[] = [];
    let probe = path;
    for (;;) {
      try {
        const real = await this.realpath(probe);
        return tail.length === 0 ? real : join(real, ...tail.reverse());
      } catch {
        if (await this.exists(probe)) return null;
        const parent = dirname(probe);
        // Root of the volume and still nothing resolvable: nothing to learn, use the input. The
        // textual check has already passed, so this is not a fail-open — it is a fall-back to it.
        if (parent === probe) return path;
        tail.push(basename(probe));
        probe = parent;
      }
    }
  }
}

function denied(reason: FsDenialReason): FsDecision {
  return { allowed: false, reason, message: DENIAL_MESSAGE[reason] };
}

/**
 * Assemble the grant list from what the daemon already knows.
 *
 * Roots are exactly the things D2 names: projects the user added, worktrees created under them,
 * checkouts, and the cwd of every live session. Nothing here invents a scope — each entry already
 * existed as a first-class object with an id.
 */
export function fsRootsFrom(sources: {
  projects?: () => { projectId: string; path: string; name?: string }[];
  worktrees?: () => { worktreeId: string; path: string; ref?: string }[];
  checkouts?: () => { id: string; path: string; name?: string }[];
  sessions?: () => { sessionId: string; cwd: string; name?: string }[];
}): () => FsRootGrant[] {
  return () => {
    const out: FsRootGrant[] = [];
    const seen = new Set<string>();
    const push = (grant: FsRootGrant): void => {
      if (grant.path.length === 0) return;
      const key = normalizePath(resolve(grant.path));
      if (seen.has(key)) return;
      seen.add(key);
      out.push(grant);
    };
    for (const p of sources.projects?.() ?? []) {
      push({ id: p.projectId, kind: "project", path: p.path, ...(p.name === undefined ? {} : { name: p.name }) });
    }
    for (const w of sources.worktrees?.() ?? []) {
      push({ id: w.worktreeId, kind: "worktree", path: w.path, ...(w.ref === undefined ? {} : { name: w.ref }) });
    }
    for (const c of sources.checkouts?.() ?? []) {
      push({ id: c.id, kind: "checkout", path: c.path, ...(c.name === undefined ? {} : { name: c.name }) });
    }
    for (const s of sources.sessions?.() ?? []) {
      push({ id: s.sessionId, kind: "session", path: s.cwd, ...(s.name === undefined ? {} : { name: s.name }) });
    }
    return out;
  };
}
