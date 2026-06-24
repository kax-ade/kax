import type { FileStatusEntry, VcsCapabilities, VcsHealth, WorktreeStatus } from "@cadre/protocol";
import type {
  CreateWorktreeParams,
  DetectResult,
  MergeParams,
  MergeResult,
  ProviderWorktree,
  RemoveWorktreeParams,
  VcsProvider,
} from "./provider.js";
import { realP4Runner, type P4Runner } from "./p4-run.js";

export interface PerforceProviderOptions {
  runner?: P4Runner;
  clientRoot?: string;
}

export class PerforceProvider implements VcsProvider {
  readonly kind = "perforce";
  readonly refKind = "stream";
  readonly capabilities = {
    isolation: "workspace",
    branches: true,
    aheadBehind: true,
    merge: true,
    fileStatus: true,
    stage: true,
    needsConnection: true,
  } satisfies VcsCapabilities;

  private readonly runner: P4Runner;
  private readonly clientRoot?: string;

  constructor(options: PerforceProviderOptions = {}) {
    this.runner = options.runner ?? realP4Runner;
    this.clientRoot = options.clientRoot;
  }

  async detectRoot(_path: string): Promise<DetectResult | null> {
    throw new Error("not implemented");
  }

  async defaultRef(_projectPath: string, _config?: unknown): Promise<string> {
    throw new Error("not implemented");
  }

  async health(projectPath: string, _config?: unknown): Promise<VcsHealth> {
    const info = await this.runner.run(["info"], { cwd: projectPath });
    if (info.code !== 0) return "unreachable";

    const login = await this.runner.run(["login", "-s"], { cwd: projectPath });
    return login.code === 0 ? "ok" : "unauthenticated";
  }

  async listWorktrees(_projectPath: string, _config?: unknown): Promise<ProviderWorktree[]> {
    throw new Error("not implemented");
  }

  async addWorktree(_p: CreateWorktreeParams): Promise<ProviderWorktree> {
    throw new Error("not implemented");
  }

  async removeWorktree(_p: RemoveWorktreeParams): Promise<void> {
    throw new Error("not implemented");
  }

  async status(_worktreePath: string, _base?: string, _config?: unknown): Promise<WorktreeStatus> {
    throw new Error("not implemented");
  }

  async fileStatuses(_worktreePath: string, _config?: unknown): Promise<FileStatusEntry[]> {
    throw new Error("not implemented");
  }

  async merge(_p: MergeParams): Promise<MergeResult> {
    throw new Error("not implemented");
  }

  async currentRef(_worktreePath: string, _config?: unknown): Promise<string> {
    throw new Error("not implemented");
  }
}
