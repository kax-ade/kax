import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Role } from "@cadre/protocol";
import { FsAuthorizer, canWrite, fsRootsFrom, localOwnerRoleResolver, type FsRootGrant } from "./authorizer.js";

let tmp: string;
let root: string;
let outside: string;

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), "cadre-authz-"));
  root = join(tmp, "project");
  outside = join(tmp, "elsewhere");
  await mkdir(root);
  await mkdir(outside);
  await writeFile(join(root, "inside.txt"), "in");
  await writeFile(join(outside, "secret.txt"), "out");
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const LOCAL = { connectionId: "conn-1" };
const REMOTE = { connectionId: "relay:m1:u-remote", identity: { userId: "u-remote", name: "R" } };

function authorizer(grants: FsRootGrant[], role: Role = "owner", opts: { symlinks?: boolean } = {}): FsAuthorizer {
  return new FsAuthorizer({
    roots: () => grants,
    roleFor: () => role,
    ...(opts.symlinks === false ? { resolveSymlinks: false } : {}),
  });
}

function projectGrant(): FsRootGrant {
  return { id: "p1", kind: "project", path: root };
}

describe("FsAuthorizer: roots", () => {
  it("allows a path inside a granted root", async () => {
    const decision = await authorizer([projectGrant()]).authorize(LOCAL, join(root, "inside.txt"), "read");
    expect(decision).toMatchObject({ allowed: true, root: { id: "p1" } });
  });

  it("allows the root itself", async () => {
    expect((await authorizer([projectGrant()]).authorize(LOCAL, root, "read")).allowed).toBe(true);
  });

  it("refuses a path under no known root", async () => {
    const decision = await authorizer([projectGrant()]).authorize(LOCAL, join(outside, "secret.txt"), "read");
    expect(decision).toEqual({ allowed: false, reason: "outside-roots", message: expect.any(String) });
  });

  it("refuses when there are no roots at all — deny by default", async () => {
    const decision = await authorizer([]).authorize(LOCAL, join(root, "inside.txt"), "read");
    expect(decision).toMatchObject({ allowed: false, reason: "outside-roots" });
  });

  it("refuses an unknown root id — a grant is a path, not a name to be asserted", async () => {
    // "unknown root" as a caller experiences it: it names a directory that is not granted.
    const decision = await authorizer([{ id: "p1", kind: "project", path: join(tmp, "never-granted") }])
      .authorize(LOCAL, join(root, "inside.txt"), "read");
    expect(decision).toMatchObject({ allowed: false, reason: "outside-roots" });
  });

  it("refuses a .. escape however it is spelled", async () => {
    const authz = authorizer([projectGrant()]);
    for (const escape of [
      join(root, "..", "elsewhere", "secret.txt"),
      `${root}/../elsewhere/secret.txt`,
      `${root}/sub/../../elsewhere/secret.txt`,
    ]) {
      expect(await authz.authorize(LOCAL, escape, "read")).toMatchObject({ allowed: false, reason: "outside-roots" });
    }
  });

  it("refuses a sibling directory that merely shares the root's prefix", async () => {
    const sibling = `${root}-secrets`;
    await mkdir(sibling);
    expect(await authorizer([projectGrant()]).authorize(LOCAL, join(sibling, "x"), "read"))
      .toMatchObject({ allowed: false, reason: "outside-roots" });
  });

  it("gives the same refusal for a path that exists and one that does not", async () => {
    const authz = authorizer([projectGrant()]);
    const present = await authz.authorize(LOCAL, join(outside, "secret.txt"), "read");
    const absent = await authz.authorize(LOCAL, join(outside, "no-such-file.txt"), "read");
    expect(present).toEqual(absent);
  });
});

describe("FsAuthorizer: links", () => {
  it("refuses a link that points out of the root", async () => {
    const link = join(root, "escape");
    try { await symlink(outside, link, "dir"); } catch { return; } // Windows without privilege
    const decision = await authorizer([projectGrant()]).authorize(LOCAL, join(link, "secret.txt"), "read");
    expect(decision).toMatchObject({ allowed: false, reason: "symlink-escape" });
  });

  it("phrases a link escape exactly like any other refusal", async () => {
    const link = join(root, "escape2");
    try { await symlink(outside, link, "dir"); } catch { return; }
    const authz = authorizer([projectGrant()]);
    const viaLink = await authz.authorize(LOCAL, join(link, "secret.txt"), "read");
    const direct = await authz.authorize(LOCAL, join(outside, "secret.txt"), "read");
    expect(viaLink).toMatchObject({ allowed: false });
    expect(direct).toMatchObject({ allowed: false });
    if (viaLink.allowed || direct.allowed) return;
    expect(viaLink.message).toBe(direct.message);
  });

  it("still allows a root that is itself reached through a link", async () => {
    const linkedRoot = join(tmp, "linked-project");
    try { await symlink(root, linkedRoot, "dir"); } catch { return; }
    const decision = await authorizer([{ id: "p1", kind: "project", path: linkedRoot }])
      .authorize(LOCAL, join(linkedRoot, "inside.txt"), "read");
    expect(decision.allowed).toBe(true);
  });

  it("allows a not-yet-existing path inside the root (a file about to be written)", async () => {
    const decision = await authorizer([projectGrant()]).authorize(LOCAL, join(root, "a", "b", "new.txt"), "write");
    expect(decision.allowed).toBe(true);
  });

  // The four cases above need a real symlink, which Windows refuses without privilege (EPERM), so
  // they no-op on this machine. These drive the same code through the injected resolver, so the
  // escape check is covered wherever the suite runs.
  describe("with an injected resolver", () => {
    /** `root/escape/...` really lives under `outside/...`, as a link would make it. */
    const linkedRealpath = async (p: string): Promise<string> => {
      const linked = join(root, "escape");
      if (p === linked || p.startsWith(`${linked}\\`) || p.startsWith(`${linked}/`)) {
        return join(outside, p.slice(linked.length));
      }
      return p;
    };

    it("refuses a path whose resolved location is outside the root", async () => {
      const authz = new FsAuthorizer({ roots: () => [projectGrant()], roleFor: () => "owner", realpath: linkedRealpath });
      expect(await authz.authorize(LOCAL, join(root, "escape", "secret.txt"), "read"))
        .toMatchObject({ allowed: false, reason: "symlink-escape" });
    });

    it("still allows a sibling path that resolves where it looks", async () => {
      const authz = new FsAuthorizer({ roots: () => [projectGrant()], roleFor: () => "owner", realpath: linkedRealpath });
      expect((await authz.authorize(LOCAL, join(root, "inside.txt"), "read")).allowed).toBe(true);
    });

    it("resolves the root too, so a linked root contains its own files", async () => {
      const linkedRoot = join(tmp, "linked");
      const authz = new FsAuthorizer({
        roots: () => [{ id: "p1", kind: "project", path: linkedRoot }],
        roleFor: () => "owner",
        realpath: async (p) => (p === linkedRoot || p.startsWith(`${linkedRoot}\\`) || p.startsWith(`${linkedRoot}/`)
          ? join(root, p.slice(linkedRoot.length))
          : p),
      });
      expect((await authz.authorize(LOCAL, join(linkedRoot, "inside.txt"), "read")).allowed).toBe(true);
    });

    it("refuses a name that exists but will not resolve — a dangling link out of the root", async () => {
      // The escape this closes: `root/link -> outside/absent`. `realpath(root/link)` fails because
      // its *target* is missing, and treating that like a missing component would re-append `link`
      // and call the path contained — after which a write would follow the link and create the
      // file outside the root.
      const link = join(root, "dangling");
      const authz = new FsAuthorizer({
        roots: () => [projectGrant()],
        roleFor: () => "owner",
        realpath: async (p) => {
          if (p === link) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          return p;
        },
        exists: async (p) => p === link || p === root || p === tmp,
      });
      expect(await authz.authorize(LOCAL, link, "write"))
        .toMatchObject({ allowed: false, reason: "symlink-escape" });
    });

    it("cannot be used as an existence oracle: resolvable-or-not is one refusal", async () => {
      const link = join(root, "dangling2");
      const deps = (targetExists: boolean) => new FsAuthorizer({
        roots: () => [{ id: "p1", kind: "project", path: join(tmp, "other-root") }],
        roleFor: () => "owner",
        realpath: async (p) => {
          if (p === link && !targetExists) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          return p;
        },
        exists: async () => true,
      });
      // Outside every root either way, and the answer does not depend on whether it resolves.
      expect(await deps(true).authorize(LOCAL, link, "read"))
        .toEqual(await deps(false).authorize(LOCAL, link, "read"));
    });

    it("resolves through the nearest existing ancestor for a path not yet created", async () => {
      const seen: string[] = [];
      const authz = new FsAuthorizer({
        roots: () => [projectGrant()],
        roleFor: () => "owner",
        realpath: async (p) => {
          seen.push(p);
          // Model a filesystem where only existing directories resolve.
          if (p === join(root, "a", "b", "new.txt") || p === join(root, "a", "b") || p === join(root, "a")) {
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          }
          return p;
        },
      });
      expect((await authz.authorize(LOCAL, join(root, "a", "b", "new.txt"), "write")).allowed).toBe(true);
      expect(seen).toContain(root);
    });
  });

  it("lets link resolution be turned off without changing textual containment", async () => {
    const link = join(root, "escape3");
    try { await symlink(outside, link, "dir"); } catch { return; }
    const decision = await authorizer([projectGrant()], "owner", { symlinks: false })
      .authorize(LOCAL, join(link, "secret.txt"), "read");
    expect(decision.allowed).toBe(true); // textually inside: the reason resolution is on by default
  });
});

describe("FsAuthorizer: roles", () => {
  it("lets an observer read and refuses it a write", async () => {
    const authz = authorizer([projectGrant()], "observer");
    expect((await authz.authorize(REMOTE, join(root, "inside.txt"), "read")).allowed).toBe(true);
    expect(await authz.authorize(REMOTE, join(root, "inside.txt"), "write"))
      .toMatchObject({ allowed: false, reason: "read-only-role" });
  });

  it("lets a collaborator and an owner write", async () => {
    for (const role of ["collaborator", "owner"] as const) {
      const authz = authorizer([projectGrant()], role);
      expect((await authz.authorize(REMOTE, join(root, "inside.txt"), "write")).allowed).toBe(true);
    }
  });

  it("refuses a caller with no role at all, before any root is consulted", async () => {
    const authz = new FsAuthorizer({
      roots: () => { throw new Error("roots must not be read for a caller with no role"); },
      roleFor: () => undefined,
    });
    expect(await authz.authorize(REMOTE, join(root, "inside.txt"), "read"))
      .toMatchObject({ allowed: false, reason: "no-role" });
  });

  it("refuses an observer a write even outside every root, with the root answer", async () => {
    // Order matters: the containment answer comes first, so a read-only caller cannot use the
    // write-refusal to probe whether a path is inside someone's project.
    const authz = authorizer([projectGrant()], "observer");
    expect(await authz.authorize(REMOTE, join(outside, "secret.txt"), "write"))
      .toMatchObject({ allowed: false, reason: "outside-roots" });
  });

  it("canWrite follows the existing role vocabulary", () => {
    expect(canWrite("owner")).toBe(true);
    expect(canWrite("collaborator")).toBe(true);
    expect(canWrite("observer")).toBe(false);
    expect(canWrite(undefined)).toBe(false);
  });
});

describe("localOwnerRoleResolver", () => {
  const shares = new Map<string, Role>([["u-share", "observer"]]);
  const resolve = localOwnerRoleResolver((userId) => shares.get(userId));

  it("treats a direct loopback connection as the machine owner", () => {
    expect(resolve({ connectionId: "conn-1" })).toBe("owner");
  });

  it("gives a relay principal exactly its machine-level share role", () => {
    expect(resolve({ connectionId: "relay:m1:u-share", identity: { userId: "u-share", name: "S" } })).toBe("observer");
  });

  it("gives a relay principal with no share no role at all", () => {
    expect(resolve({ connectionId: "relay:m1:u-x", identity: { userId: "u-x", name: "X" } })).toBeUndefined();
    expect(resolve({ connectionId: "relay:m1" })).toBeUndefined();
  });
});

describe("fsRootsFrom", () => {
  it("collects projects, worktrees, checkouts and session cwds", () => {
    const roots = fsRootsFrom({
      projects: () => [{ projectId: "p1", path: "/a", name: "A" }],
      worktrees: () => [{ worktreeId: "w1", path: "/b", ref: "feat" }],
      checkouts: () => [{ id: "c1", path: "/c" }],
      sessions: () => [{ sessionId: "s1", cwd: "/d" }],
    })();
    expect(roots.map((r) => [r.kind, r.id])).toEqual([
      ["project", "p1"], ["worktree", "w1"], ["checkout", "c1"], ["session", "s1"],
    ]);
  });

  it("dedupes a session cwd that is already its project's root", () => {
    const roots = fsRootsFrom({
      projects: () => [{ projectId: "p1", path: "/a" }],
      sessions: () => [{ sessionId: "s1", cwd: "/a" }],
    })();
    expect(roots).toHaveLength(1);
    expect(roots[0]?.kind).toBe("project");
  });

  it("is re-read per call, so a project added later becomes reachable", () => {
    const projects: { projectId: string; path: string }[] = [];
    const roots = fsRootsFrom({ projects: () => projects });
    expect(roots()).toEqual([]);
    projects.push({ projectId: "p1", path: "/a" });
    expect(roots()).toHaveLength(1);
  });
});
