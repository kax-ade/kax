import type { VcsCapabilities, WorktreeInfo, WorktreeStatus, FileStatusEntry, VcsHealth } from "@cadre/protocol";

export interface DetectResult { root: string; config?: unknown; defaultRef?: string }

export interface CreateWorktreeParams { projectPath: string; ref: string; base?: string; dest: string; config?: unknown }
export interface RemoveWorktreeParams { projectPath: string; worktreePath: string; ref: string; deleteRef?: boolean; config?: unknown }
export interface MergeParams { projectPath: string; worktreePath: string; ref: string; into: string; config?: unknown }
export interface MergeResult { ok: boolean; conflict?: boolean; message?: string }

export interface ProviderWorktree { ref: string; path: string; isPrimary: boolean }

export interface VcsProvider {
  readonly kind: string;
  readonly refKind: string;
  readonly capabilities: VcsCapabilities;
  /** Return a DetectResult if `path` is (or is inside) a repo this provider owns, else null. */
  detectRoot(path: string): Promise<DetectResult | null>;
  defaultRef(projectPath: string, config?: unknown): Promise<string>;
  health(projectPath: string, config?: unknown): Promise<VcsHealth>;
  listWorktrees(projectPath: string, config?: unknown): Promise<ProviderWorktree[]>;
  addWorktree(p: CreateWorktreeParams): Promise<ProviderWorktree>;
  removeWorktree(p: RemoveWorktreeParams): Promise<void>;
  status(worktreePath: string, base?: string, config?: unknown): Promise<WorktreeStatus>;
  fileStatuses(worktreePath: string, config?: unknown): Promise<FileStatusEntry[]>;
  merge(p: MergeParams): Promise<MergeResult>;
  currentRef(worktreePath: string, config?: unknown): Promise<string>;
}

export type { WorktreeInfo, WorktreeStatus, FileStatusEntry };
