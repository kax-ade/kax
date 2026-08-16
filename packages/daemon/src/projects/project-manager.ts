import { randomUUID } from "node:crypto";
import type { ClientCommandMsg, DaemonEventMsg, ProjectInfo, SpawnTargetMsg, WorktreeInfo } from "@cadre/protocol";
import type { ReplyContext } from "@cadre/transport";
import type { VcsRegistry } from "../vcs/registry.js";
import { ProjectRegistry } from "./project-registry.js";
import type { ProjectStore } from "./store.js";
import { WorktreeManager } from "./worktree-manager.js";
import { WorktreeWatcher, type WorktreeWatcherOptions } from "./worktree-watcher.js";

export type ProjectEventHandler = (event: DaemonEventMsg) => void;
export interface ProjectWorktreeWatcher {
  start(): void | Promise<void>;
  stop(): void | Promise<void>;
}
export type CreateWorktreeWatcher = (options: WorktreeWatcherOptions) => ProjectWorktreeWatcher;

export interface ProjectManagerDeps {
  vcs: VcsRegistry;
  store: ProjectStore;
  worktreeRoot?: string;
  newId?: () => string;
  now?: () => string;
  createWatcher?: CreateWorktreeWatcher;
}

type VcsCommand = Extract<ClientCommandMsg, {
  type:
    | "project.list"
    | "project.add"
    | "project.remove"
    | "project.reconnect"
    | "worktree.list"
    | "worktree.create"
    | "worktree.remove"
    | "worktree.merge"
    | "worktree.openReview";
}>;

export class ProjectManager {
  private readonly vcs: VcsRegistry;
  private readonly registry: ProjectRegistry;
  private readonly worktreeRoot?: string;
  private readonly newId: () => string;
  private readonly now: () => string;
  private readonly handlers = new Set<ProjectEventHandler>();
  private readonly worktreeManagers = new Map<string, WorktreeManager>();
  private readonly projectByWorktreeId = new Map<string, string>();
  /** Every worktree this daemon has seen, by id. See {@link ProjectManager.knownWorktrees}. */
  private readonly worktreesById = new Map<string, WorktreeInfo>();
  private readonly watchers = new Map<string, ProjectWorktreeWatcher>();
  private readonly createWatcher: CreateWorktreeWatcher;
  private hydratePromise?: Promise<void>;

  constructor(deps: ProjectManagerDeps) {
    this.vcs = deps.vcs;
    this.newId = deps.newId ?? (() => randomUUID());
    this.registry = new ProjectRegistry({ vcs: deps.vcs, store: deps.store, newId: this.newId, now: deps.now });
    this.worktreeRoot = deps.worktreeRoot;
    this.now = deps.now ?? (() => new Date().toISOString());
    this.createWatcher = deps.createWatcher ?? ((options) => new WorktreeWatcher(options));
  }

  onEvent(handler: ProjectEventHandler): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  async handle(command: VcsCommand, ctx: ReplyContext = { connectionId: "direct", reply: () => {} }): Promise<void> {
    try {
      await this.ensureHydrated();
      switch (command.type) {
        case "project.list":
          ctx.reply({ type: "project.list.result", projects: this.registry.list() });
          return;
        case "project.add": {
          const project = await this.registry.add(command.machineId, command.path);
          const event: DaemonEventMsg = command.requestId
            ? { type: "project.lifecycle", change: "added", project, requestId: command.requestId }
            : { type: "project.lifecycle", change: "added", project };
          this.emit(event);
          return;
        }
        case "project.remove": {
          const project = this.requireProject(command.projectId);
          await this.stopProjectWatchers(command.projectId);
          await this.registry.remove(command.projectId);
          this.worktreeManagers.delete(command.projectId);
          this.emit({ type: "project.lifecycle", change: "removed", project });
          return;
        }
        case "project.reconnect": {
          const project = this.requireProject(command.projectId);
          const provider = this.requireProvider(project);
          const health = await provider.health(project.path, project.vcs.config);
          this.emit({ type: "project.lifecycle", change: "health", project: { ...project, health } });
          return;
        }
        case "worktree.list": {
          const project = this.requireProject(command.projectId);
          const worktrees = await this.managerFor(project).list(project);
          this.reconcile(project, worktrees);
          for (const worktree of worktrees) {
            await this.startWatcher(project, worktree);
          }
          ctx.reply({ type: "worktree.list.result", projectId: command.projectId, worktrees });
          return;
        }
        case "worktree.create": {
          const project = this.requireProject(command.projectId);
          const worktree = await this.managerFor(project).create(project, command.ref, command.base);
          this.record(project, worktree);
          await this.startWatcher(project, worktree);
          this.emit({ type: "worktree.lifecycle", change: "created", worktree });
          return;
        }
        case "worktree.remove": {
          const { project, manager } = await this.findWorktree(command.worktreeId);
          const worktree = await manager.remove(project, command.worktreeId, command.deleteRef);
          await this.stopWatcher(command.worktreeId);
          this.projectByWorktreeId.delete(command.worktreeId);
          this.worktreesById.delete(command.worktreeId);
          this.emit({ type: "worktree.lifecycle", change: "removed", worktree });
          return;
        }
        case "worktree.merge": {
          const { project, manager } = await this.findWorktree(command.worktreeId);
          const { worktree, result } = await manager.merge(project, command.worktreeId, command.into);
          if (!result.ok) throw new Error(result.message ?? "worktree merge failed");
          this.emit({ type: "worktree.lifecycle", change: "merged", worktree });
          return;
        }
        case "worktree.openReview":
          await this.findWorktree(command.worktreeId);
          return;
      }
    } catch (error) {
      this.replyError(ctx, error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * The projects known right now, synchronously.
   *
   * D2's grants are roots, and a project is one. `FsAuthorizer` re-reads its root list per request
   * so a project added mid-session becomes reachable immediately — which rules out an async
   * accessor, and rules out a snapshot taken at wiring time. Empty until the registry has
   * hydrated, which fails closed: no roots means no access.
   */
  listProjects(): ProjectInfo[] {
    return this.registry.list();
  }

  /**
   * Every worktree this daemon has seen, synchronously.
   *
   * The companion to {@link listProjects}, and it exists for the same consumer: D2 grants a
   * *worktree* as a root in its own right, and a sidecar worktree lives outside its project
   * directory (`worktreeRoot`, `~/.cadre/worktrees` by default), so a grant list built from
   * projects alone does not contain it. Without this, opening a file in a worktree is refused until
   * a session happens to be running there and refused again the moment it ends.
   *
   * Synchronous, therefore a cache rather than a query: `FsAuthorizer` re-reads its roots on every
   * request, and enumerating worktrees means running the VCS - a subprocess per `stat` would undo
   * the pipelining the whole seam is built around. It is filled by the ordinary lifecycle
   * (`worktree.list`, `worktree.create`, and spawning into one), which is also what the client does
   * on connect, and emptied when a worktree or its project goes away. Empty means no grants, which
   * fails closed.
   */
  knownWorktrees(): WorktreeInfo[] {
    return [...this.worktreesById.values()];
  }

  private record(project: ProjectInfo, worktree: WorktreeInfo): void {
    this.projectByWorktreeId.set(worktree.worktreeId, project.projectId);
    this.worktreesById.set(worktree.worktreeId, worktree);
  }

  /**
   * Replace what is known about one project's worktrees with what the VCS just reported.
   *
   * Recording without forgetting would leave a worktree removed *outside* CADRE - `git worktree
   * remove`, a deleted directory - granted as a filesystem root for the life of the daemon, and a
   * path that is granted because of something that no longer exists is a grant nobody can reason
   * about. A full listing is the one moment the truth is in hand, so it is also the moment to drop
   * what the listing does not contain.
   */
  private reconcile(project: ProjectInfo, worktrees: WorktreeInfo[]): void {
    const present = new Set(worktrees.map((worktree) => worktree.worktreeId));
    for (const [worktreeId, known] of this.worktreesById) {
      if (known.projectId !== project.projectId || present.has(worktreeId)) continue;
      this.worktreesById.delete(worktreeId);
      this.projectByWorktreeId.delete(worktreeId);
    }
    for (const worktree of worktrees) this.record(project, worktree);
  }

  async resolveSpawnTarget(target: SpawnTargetMsg): Promise<{ cwd: string; projectId: string; worktreeId?: string; ref?: string }> {
    await this.ensureHydrated();
    if (target.kind === "project") {
      const project = this.requireProject(target.projectId);
      const worktrees = await this.managerFor(project).list(project);
      this.reconcile(project, worktrees);
      const primary = worktrees.find((worktree) => worktree.isPrimary);
      return {
        cwd: project.path,
        projectId: project.projectId,
        worktreeId: primary?.worktreeId,
        ref: primary?.ref,
      };
    }

    if (target.kind === "worktree.existing") {
      const { project, manager } = await this.findWorktree(target.worktreeId);
      const worktree = (await manager.list(project)).find((candidate) => candidate.worktreeId === target.worktreeId);
      if (!worktree) throw new Error(`unknown worktree ${target.worktreeId}`);
      this.record(project, worktree);
      return { cwd: worktree.path, projectId: project.projectId, worktreeId: worktree.worktreeId, ref: worktree.ref };
    }

    const project = this.requireProject(target.projectId);
    const ref = target.ref ?? this.autoRef();
    const worktree = await this.managerFor(project).create(project, ref, target.base);
    this.record(project, worktree);
    await this.startWatcher(project, worktree);
    this.emit({ type: "worktree.lifecycle", change: "created", worktree });
    return { cwd: worktree.path, projectId: project.projectId, worktreeId: worktree.worktreeId, ref: worktree.ref };
  }

  async stopAll(): Promise<void> {
    const watchers = [...this.watchers.values()];
    this.watchers.clear();
    await Promise.all(watchers.map((watcher) => Promise.resolve(watcher.stop())));
  }

  /**
   * Load the persisted projects once — but only once *successfully*.
   *
   * `??=` on its own caches the promise, and a rejected promise is a promise. One transient
   * `EACCES` on `~/.cadre/state.json` therefore poisoned every later project command with the same
   * stale error, for the life of the daemon, with a perfectly readable file on disk. The in-flight
   * promise is still shared, so concurrent callers hydrate once; a failure is simply not kept.
   */
  private async ensureHydrated(): Promise<void> {
    const pending = this.hydratePromise ?? this.registry.hydrate();
    this.hydratePromise = pending;
    try {
      await pending;
    } catch (error) {
      if (this.hydratePromise === pending) this.hydratePromise = undefined;
      throw error;
    }
  }

  private emit(event: DaemonEventMsg): void {
    for (const handler of this.handlers) handler(event);
  }

  private replyError(ctx: ReplyContext, message: string): void {
    ctx.reply({
      type: "session.event",
      sessionId: "vcs",
      seq: 0,
      ts: this.now(),
      event: { kind: "error", data: { message } },
    });
  }

  private requireProject(projectId: string): ProjectInfo {
    const project = this.registry.get(projectId);
    if (!project) throw new Error(`unknown project ${projectId}`);
    return project;
  }

  private requireProvider(project: ProjectInfo) {
    const provider = this.vcs.resolve(project.vcs.kind);
    if (!provider) throw new Error(`unknown VCS provider ${project.vcs.kind}`);
    return provider;
  }

  private managerFor(project: ProjectInfo): WorktreeManager {
    const existing = this.worktreeManagers.get(project.projectId);
    if (existing) return existing;
    const manager = new WorktreeManager({
      provider: this.requireProvider(project),
      worktreeRoot: this.worktreeRoot,
      newId: this.newId,
      now: this.now,
    });
    this.worktreeManagers.set(project.projectId, manager);
    return manager;
  }

  private async findWorktree(worktreeId: string): Promise<{ project: ProjectInfo; manager: WorktreeManager }> {
    const projectId = this.projectByWorktreeId.get(worktreeId);
    if (projectId) {
      const project = this.requireProject(projectId);
      return { project, manager: this.managerFor(project) };
    }

    for (const project of this.registry.list()) {
      const manager = this.managerFor(project);
      const worktrees = await manager.list(project);
      const found = worktrees.find((worktree) => worktree.worktreeId === worktreeId);
      if (found) {
        this.record(project, found);
        return { project, manager };
      }
    }
    throw new Error(`unknown worktree ${worktreeId}`);
  }

  private async startWatcher(project: ProjectInfo, worktree: WorktreeInfo): Promise<void> {
    if (this.watchers.has(worktree.worktreeId)) return;
    const watcher = this.createWatcher({
      provider: this.requireProvider(project),
      project,
      worktree,
      onStatus: (event) => this.emit(event),
    });
    this.watchers.set(worktree.worktreeId, watcher);
    try {
      await Promise.resolve(watcher.start());
    } catch (error) {
      this.watchers.delete(worktree.worktreeId);
      throw error;
    }
  }

  private async stopWatcher(worktreeId: string): Promise<void> {
    const watcher = this.watchers.get(worktreeId);
    if (!watcher) return;
    this.watchers.delete(worktreeId);
    await Promise.resolve(watcher.stop());
  }

  private async stopProjectWatchers(projectId: string): Promise<void> {
    const worktreeIds = [...this.projectByWorktreeId.entries()]
      .filter(([, candidateProjectId]) => candidateProjectId === projectId)
      .map(([worktreeId]) => worktreeId);
    await Promise.all(worktreeIds.map((worktreeId) => this.stopWatcher(worktreeId)));
    for (const worktreeId of worktreeIds) {
      this.projectByWorktreeId.delete(worktreeId);
      this.worktreesById.delete(worktreeId);
    }
  }

  private autoRef(): string {
    return `cadre/${this.newId().slice(0, 8)}`;
  }
}
