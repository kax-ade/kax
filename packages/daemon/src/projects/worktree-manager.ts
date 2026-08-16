import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, normalize } from "node:path";
import type { ProjectInfo, WorktreeInfo } from "@cadre/protocol";
import type { MergeResult, ProviderWorktree, VcsProvider } from "../vcs/provider.js";

export interface WorktreeManagerDeps {
  provider: VcsProvider;
  worktreeRoot?: string;
  newId?: () => string;
  now?: () => string;
}

export class WorktreeManager {
  private readonly provider: VcsProvider;
  private readonly worktreeRoot: string;
  private readonly newId: () => string;
  private readonly now: () => string;
  private readonly idsByPath = new Map<string, string>();

  constructor(deps: WorktreeManagerDeps) {
    this.provider = deps.provider;
    this.worktreeRoot = deps.worktreeRoot ?? join(homedir(), ".cadre", "worktrees");
    this.newId = deps.newId ?? (() => randomUUID());
    this.now = deps.now ?? (() => new Date().toISOString());
  }

  async list(project: ProjectInfo): Promise<WorktreeInfo[]> {
    const worktrees = await this.provider.listWorktrees(project.path, project.vcs.config);
    return Promise.all(worktrees.map((worktree) => this.toWorktreeInfo(project, worktree)));
  }

  async create(project: ProjectInfo, ref: string, base?: string): Promise<WorktreeInfo> {
    const dest = join(this.worktreeRoot, project.name, slug(ref));
    const worktree = await this.provider.addWorktree({
      projectPath: project.path,
      ref,
      base,
      dest,
      config: project.vcs.config,
    });
    return this.toWorktreeInfo(project, worktree);
  }

  async remove(project: ProjectInfo, worktreeId: string, deleteRef?: boolean): Promise<WorktreeInfo> {
    const worktree = await this.find(project, worktreeId);
    if (worktree.isPrimary || normalize(worktree.path) === normalize(project.path)) {
      throw new Error("cannot remove primary worktree");
    }
    await this.provider.removeWorktree({
      projectPath: project.path,
      worktreePath: worktree.path,
      ref: worktree.ref,
      deleteRef,
      config: project.vcs.config,
    });
    this.idsByPath.delete(pathKey(worktree.path));
    return worktree;
  }

  async merge(project: ProjectInfo, worktreeId: string, into?: string): Promise<{ worktree: WorktreeInfo; result: MergeResult }> {
    const worktree = await this.find(project, worktreeId);
    const result = await this.provider.merge({
      projectPath: project.path,
      worktreePath: worktree.path,
      ref: worktree.ref,
      into: into ?? project.defaultRef ?? "main",
      config: project.vcs.config,
    });
    return { worktree, result };
  }

  private async find(project: ProjectInfo, worktreeId: string): Promise<WorktreeInfo> {
    const worktree = (await this.list(project)).find((candidate) => candidate.worktreeId === worktreeId);
    if (!worktree) throw new Error(`unknown worktree ${worktreeId}`);
    return worktree;
  }

  private async toWorktreeInfo(project: ProjectInfo, worktree: ProviderWorktree): Promise<WorktreeInfo> {
    return {
      worktreeId: this.idForPath(worktree.path),
      projectId: project.projectId,
      ref: worktree.ref,
      path: worktree.path,
      isPrimary: worktree.isPrimary,
      status: await this.provider.status(worktree.path, project.defaultRef, project.vcs.config),
      lastActivityAt: this.now(),
    };
  }

  private idForPath(path: string): string {
    const key = pathKey(path);
    const existing = this.idsByPath.get(key);
    if (existing) return existing;
    const id = this.newId();
    this.idsByPath.set(key, id);
    return id;
  }
}

/**
 * A ref reduced to one safe path segment under `worktreeRoot`.
 *
 * **`.` and `..` are not merely ugly names, they are other directories.** `.` is in the allowed
 * class, so both used to pass through untouched and `join(worktreeRoot, project.name, slug(ref))`
 * resolved to the project directory or its parent — a worktree created over somebody else's files,
 * or removed from outside the root entirely. Nothing here caught it; it was safe only because git
 * rejects both as ref names and `NoneProvider` refuses worktrees at all, which is containment
 * enforced by the layer below the one that claims it.
 *
 * Leading dots are therefore stripped after the character class, which also removes the
 * `.git`-shaped names a segment beside a repository should not have. The fallback then covers a ref
 * that was nothing but dots and separators.
 */
export function slug(ref: string): string {
  return ref
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[.-]+|-+$/g, "")
    || "worktree";
}

function pathKey(path: string): string {
  return normalize(path);
}
