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

const NO_VCS_OPERATIONS = "none provider has no VCS operations";

export class NoneProvider implements VcsProvider {
  readonly kind = "none";
  readonly refKind = "none";
  readonly capabilities = {
    isolation: "none",
    branches: false,
    aheadBehind: false,
    merge: false,
    fileStatus: false,
    stage: false,
    needsConnection: false,
  } satisfies VcsCapabilities;

  async detectRoot(path: string): Promise<DetectResult> {
    return { root: path };
  }

  async defaultRef(_projectPath: string, _config?: unknown): Promise<string> {
    throw new Error(NO_VCS_OPERATIONS);
  }

  async health(_projectPath: string, _config?: unknown): Promise<VcsHealth> {
    return "ok";
  }

  async listWorktrees(_projectPath: string, _config?: unknown): Promise<ProviderWorktree[]> {
    return [];
  }

  async addWorktree(_p: CreateWorktreeParams): Promise<ProviderWorktree> {
    throw new Error(NO_VCS_OPERATIONS);
  }

  async removeWorktree(_p: RemoveWorktreeParams): Promise<void> {
    throw new Error(NO_VCS_OPERATIONS);
  }

  async status(_worktreePath: string, _base?: string, _config?: unknown): Promise<WorktreeStatus> {
    return { state: "clean", changedFiles: 0 };
  }

  async fileStatuses(_worktreePath: string, _config?: unknown): Promise<FileStatusEntry[]> {
    return [];
  }

  async merge(_p: MergeParams): Promise<MergeResult> {
    throw new Error(NO_VCS_OPERATIONS);
  }

  async currentRef(_worktreePath: string, _config?: unknown): Promise<string> {
    throw new Error(NO_VCS_OPERATIONS);
  }
}
