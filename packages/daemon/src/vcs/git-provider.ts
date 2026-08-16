import { mkdir } from "node:fs/promises";
import { dirname, normalize } from "node:path";
import type { FileEntryStatus, FileStatusEntry, VcsCapabilities, VcsHealth, WorktreeStatus } from "@cadre/protocol";
import type {
  CreateWorktreeParams,
  DetectResult,
  MergeParams,
  MergeResult,
  ProviderWorktree,
  RemoveWorktreeParams,
  VcsProvider,
} from "./provider.js";
import { runGit, type RunResult } from "./run.js";

export class GitProvider implements VcsProvider {
  readonly kind = "git";
  readonly refKind = "branch";
  readonly capabilities = {
    isolation: "worktree",
    branches: true,
    aheadBehind: true,
    merge: true,
    fileStatus: true,
    stage: true,
    needsConnection: false,
  } satisfies VcsCapabilities;

  async detectRoot(path: string): Promise<DetectResult | null> {
    const result = await runGit(path, ["rev-parse", "--show-toplevel"]);
    if (result.code !== 0) return null;
    const root = result.stdout.trim();
    return root ? { root: normalize(root) } : null;
  }

  async defaultRef(projectPath: string, _config?: unknown): Promise<string> {
    const result = await runGit(projectPath, ["symbolic-ref", "--short", "HEAD"]);
    const ref = result.stdout.trim();
    return result.code === 0 && ref ? ref : "main";
  }

  async health(_projectPath: string, _config?: unknown): Promise<VcsHealth> {
    return "ok";
  }

  async listWorktrees(projectPath: string, _config?: unknown): Promise<ProviderWorktree[]> {
    const result = await runGit(projectPath, ["worktree", "list", "--porcelain"]);
    assertGitOk(result, "git worktree list");
    return parseWorktreeList(result.stdout);
  }

  async addWorktree(p: CreateWorktreeParams): Promise<ProviderWorktree> {
    await mkdir(dirname(p.dest), { recursive: true });
    const branchExists = await runGit(p.projectPath, ["show-ref", "--verify", "--quiet", `refs/heads/${p.ref}`]);
    const args = branchExists.code === 0
      ? ["worktree", "add", p.dest, p.ref]
      : ["worktree", "add", "-b", p.ref, p.dest, p.base ?? "HEAD"];
    const result = await runGit(p.projectPath, args);
    assertGitOk(result, "git worktree add");
    return { ref: p.ref, path: p.dest, isPrimary: false };
  }

  async removeWorktree(p: RemoveWorktreeParams): Promise<void> {
    const removeResult = await runGit(p.projectPath, ["worktree", "remove", p.worktreePath]);
    assertGitOk(removeResult, "git worktree remove");
    if (p.deleteRef) {
      const branchResult = await runGit(p.projectPath, ["branch", "-D", p.ref]);
      assertGitOk(branchResult, "git branch -D");
    }
  }

  async status(worktreePath: string, base?: string, _config?: unknown): Promise<WorktreeStatus> {
    const entries = await this.statusEntries(worktreePath);
    const status: WorktreeStatus = {
      state: statusState(entries),
      changedFiles: entries.length,
    };
    const divergence = await divergenceCounts(worktreePath, base);
    return divergence ? { ...status, ...divergence } : status;
  }

  async fileStatuses(worktreePath: string, _config?: unknown): Promise<FileStatusEntry[]> {
    return (await this.statusEntries(worktreePath)).map((entry) => ({
      path: entry.path,
      status: fileEntryStatus(entry.code),
    }));
  }

  async merge(p: MergeParams): Promise<MergeResult> {
    const intoPath = await this.worktreePathForRef(p.projectPath, p.into) ?? p.projectPath;
    const result = await runGit(intoPath, ["merge", p.ref]);
    if (result.code === 0) return { ok: true };

    const message = gitMessage(result);
    // Asked of the index, not of git's prose. Matching the English word `CONFLICT` in the output
    // made this branch depend on the user's locale *and* on `merge.verbosity`, which suppresses
    // exactly that line at level 0 — and when the branch is missed the merge is never aborted, so
    // the worktree is left with an unmerged index for the next command to trip over.
    if (await hasUnmergedPaths(intoPath)) {
      await runGit(intoPath, ["merge", "--abort"]);
      return { ok: false, conflict: true, message };
    }
    return { ok: false, message };
  }

  async currentRef(worktreePath: string, _config?: unknown): Promise<string> {
    const result = await runGit(worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"]);
    assertGitOk(result, "git rev-parse --abbrev-ref HEAD");
    return result.stdout.trim();
  }

  private async worktreePathForRef(projectPath: string, ref: string): Promise<string | null> {
    const worktrees = await this.listWorktrees(projectPath);
    return worktrees.find((worktree) => worktree.ref === ref)?.path ?? null;
  }

  private async statusEntries(worktreePath: string): Promise<StatusEntry[]> {
    const result = await runGit(worktreePath, ["status", "--porcelain=v1", "-z"]);
    assertGitOk(result, "git status");
    return parseStatusZ(result.stdout);
  }
}

interface StatusEntry {
  /** The two-character `XY` status field. */
  code: string;
  /** The path exactly as it is on disk. */
  path: string;
}

/**
 * Parse `git status --porcelain=v1 -z`.
 *
 * `-z` is not an optimisation, it is the only form that carries a filename. Without it git quotes
 * any path it considers unusual — a space is enough — and octal-escapes every non-ASCII byte, so
 * `line.slice(3)` returned `"b c.txt"` with the quotes still in it and `naïve.txt` as
 * `na\303\257ve.txt`: names that match nothing on disk. `core.quotePath=false` fixes only the
 * second of those.
 *
 * The `-z` form also drops the ` -> ` in a rename and reverses the two paths, so the destination is
 * the record's own field and the source is a separate NUL-terminated field after it — which is why
 * that field has to be stepped over rather than counted as another changed file.
 */
function parseStatusZ(output: string): StatusEntry[] {
  const fields = output.split("\0");
  const entries: StatusEntry[] = [];
  for (let i = 0; i < fields.length; i += 1) {
    const field = fields[i];
    if (field === undefined || field.length === 0) continue; // the trailing terminator
    const code = field.slice(0, 2);
    entries.push({ code, path: field.slice(3) });
    if (code.includes("R") || code.includes("C")) i += 1; // the source path, not a record
  }
  return entries;
}

function parseWorktreeList(output: string): ProviderWorktree[] {
  const worktrees: ProviderWorktree[] = [];
  let current: ProviderWorktree | null = null;

  for (const line of output.split(/\r?\n/)) {
    if (!line) continue;
    if (line.startsWith("worktree ")) {
      if (current) worktrees.push(current);
      current = {
        path: normalize(line.slice("worktree ".length)),
        ref: "HEAD",
        isPrimary: worktrees.length === 0,
      };
      continue;
    }
    if (current && line.startsWith("branch ")) {
      current.ref = shortBranchName(line.slice("branch ".length));
    }
  }

  if (current) worktrees.push(current);
  return worktrees;
}

function shortBranchName(ref: string): string {
  return ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
}

function statusState(entries: StatusEntry[]): WorktreeStatus["state"] {
  if (entries.some((entry) => ["UU", "AA", "DD"].includes(entry.code))) return "conflict";
  return entries.length > 0 ? "dirty" : "clean";
}

function fileEntryStatus(code: string): FileEntryStatus {
  if (code === "??") return "untracked";
  if (["UU", "AA", "DD"].includes(code) || code.includes("U")) return "conflicted";
  if (code.includes("R")) return "renamed";
  if (code.includes("D")) return "deleted";
  if (code.includes("A")) return "added";
  if (code.includes("M")) return "modified";
  return "clean";
}

async function divergenceCounts(worktreePath: string, base?: string): Promise<Pick<WorktreeStatus, "ahead" | "behind"> | null> {
  const upstream = await runGit(worktreePath, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]);
  const compareTo = upstream.code === 0 && upstream.stdout.trim() ? "@{upstream}" : base;
  if (!compareTo) return null;

  const result = await runGit(worktreePath, ["rev-list", "--left-right", "--count", `${compareTo}...HEAD`]);
  if (result.code !== 0) return null;
  const [behindRaw, aheadRaw] = result.stdout.trim().split(/\s+/);
  const behind = Number.parseInt(behindRaw ?? "", 10);
  const ahead = Number.parseInt(aheadRaw ?? "", 10);
  return Number.isInteger(behind) && Number.isInteger(ahead) ? { ahead, behind } : null;
}

/**
 * Does the index hold unmerged entries — the definition of "this worktree is mid-conflict".
 *
 * Structural where the old check was linguistic, so it holds under a translated git and under a
 * `merge.verbosity` that prints no per-file lines at all.
 */
async function hasUnmergedPaths(worktreePath: string): Promise<boolean> {
  const result = await runGit(worktreePath, ["ls-files", "--unmerged"]);
  return result.code === 0 && result.stdout.trim().length > 0;
}

function assertGitOk(result: RunResult, command: string): void {
  if (result.code === 0) return;
  throw new Error(`${command} failed: ${gitMessage(result)}`);
}

function gitMessage(result: RunResult): string {
  return [result.stderr, result.stdout].map((part) => part.trim()).filter(Boolean).join("\n");
}
