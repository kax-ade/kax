import type { DaemonEventMsg, ProjectInfo, WorktreeInfo } from "@cadre/protocol";
import type { FSWatcher } from "chokidar";
import type { VcsProvider } from "../vcs/provider.js";

export type WorktreeStatusEvent = Extract<DaemonEventMsg, { type: "worktree.status" }>;

export interface WorktreeWatcherOptions {
  provider: VcsProvider;
  project: ProjectInfo;
  worktree: WorktreeInfo;
  onStatus: (event: WorktreeStatusEvent) => void;
  debounceMs?: number;
  now?: () => string;
}

export class WorktreeWatcher {
  private readonly provider: VcsProvider;
  private readonly project: ProjectInfo;
  private readonly worktree: WorktreeInfo;
  private readonly onStatus: (event: WorktreeStatusEvent) => void;
  private readonly debounceMs: number;
  private watcher?: FSWatcher;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(options: WorktreeWatcherOptions) {
    this.provider = options.provider;
    this.project = options.project;
    this.worktree = options.worktree;
    this.onStatus = options.onStatus;
    this.debounceMs = options.debounceMs ?? 250;
  }

  async refresh(): Promise<void> {
    const status = await this.provider.status(this.worktree.path, this.project.defaultRef, this.project.vcs.config);
    const event: WorktreeStatusEvent = {
      type: "worktree.status",
      worktreeId: this.worktree.worktreeId,
      status,
    };
    if (this.provider.capabilities.fileStatus) {
      event.files = await this.provider.fileStatuses(this.worktree.path, this.project.vcs.config);
    }
    this.onStatus(event);
  }

  async start(): Promise<void> {
    if (this.watcher) return;
    const { watch } = await import("chokidar");
    this.watcher = watch(this.worktree.path, { ignored: /\.git\//, ignoreInitial: true }).on("all", () => {
      this.scheduleRefresh();
    });
  }

  async stop(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const watcher = this.watcher;
    this.watcher = undefined;
    await watcher?.close();
  }

  private scheduleRefresh(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.refresh();
    }, this.debounceMs);
  }
}
