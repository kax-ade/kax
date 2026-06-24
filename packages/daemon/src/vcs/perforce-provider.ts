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
import { realP4Runner, type P4Runner } from "./p4-run.js";

export interface PerforceProviderOptions {
  runner?: P4Runner;
  clientRoot?: string;
}

export interface PerforceConfig {
  port?: string;
  user?: string;
  client?: string;
  stream?: string;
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

  async detectRoot(path: string): Promise<DetectResult | null> {
    const info = await this.info(path);
    if (!info) return null;
    const root = info.clientRoot;
    if (!root || !isInside(path, root)) return null;
    return {
      root,
      config: configFromInfo(info),
    };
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

  async listWorktrees(projectPath: string, _config?: unknown): Promise<ProviderWorktree[]> {
    const info = await this.info(projectPath);
    if (!info?.clientRoot || !info.clientStream) return [];
    return [{ ref: info.clientStream, path: info.clientRoot, isPrimary: true }];
  }

  async addWorktree(_p: CreateWorktreeParams): Promise<ProviderWorktree> {
    throw new Error("not implemented");
  }

  async removeWorktree(_p: RemoveWorktreeParams): Promise<void> {
    throw new Error("not implemented");
  }

  async status(worktreePath: string, _base?: string, _config?: unknown): Promise<WorktreeStatus> {
    const opened = await this.runner.run(["-ztag", "opened", "-c", "default"], { cwd: worktreePath });
    const openedRows = opened.code === 0 ? parseZtag(opened.stdout) : [];
    const unresolved = await this.runner.run(["-ztag", "resolve", "-n"], { cwd: worktreePath });
    const unresolvedRows = unresolved.code === 0 ? parseZtag(unresolved.stdout) : [];
    const shelved = await this.runner.run(["-ztag", "changes", "-s", "shelved"], { cwd: worktreePath });
    const shelvedRows = shelved.code === 0 ? parseZtag(shelved.stdout) : [];
    const sync = await this.runner.run(["-ztag", "sync", "-n"], { cwd: worktreePath });

    const status: WorktreeStatus = {
      state: unresolvedRows.length > 0 ? "conflict" : openedRows.length > 0 ? "dirty" : "clean",
      changedFiles: openedRows.length,
      ahead: openedRows.length + shelvedRows.length,
    };
    if (sync.code === 0) status.behind = ztagOrLineCount(sync.stdout);
    return status;
  }

  async fileStatuses(worktreePath: string, _config?: unknown): Promise<FileStatusEntry[]> {
    const root = this.clientRoot ?? worktreePath;
    const opened = await this.runner.run(["-ztag", "opened"], { cwd: worktreePath });
    const status = await this.runner.run(["-ztag", "status"], { cwd: worktreePath });
    const openedRows = opened.code === 0 ? parseZtag(opened.stdout) : [];
    const statusRows = status.code === 0 ? parseZtag(status.stdout) : [];
    return [
      ...openedRows.map((row) => ({
        path: relativeClientPath(row.clientFile ?? row.depotFile ?? "", root),
        status: actionStatus(row.action),
      })),
      ...statusRows.map((row) => ({
        path: relativeClientPath(row.clientFile ?? row.depotFile ?? "", root),
        status: row.action === "add" ? "untracked" as const : actionStatus(row.action),
      })),
    ];
  }

  async merge(_p: MergeParams): Promise<MergeResult> {
    throw new Error("not implemented");
  }

  async currentRef(_worktreePath: string, _config?: unknown): Promise<string> {
    throw new Error("not implemented");
  }

  private async info(cwd: string): Promise<Record<string, string> | null> {
    const result = await this.runner.run(["-ztag", "info"], { cwd });
    if (result.code !== 0) return null;
    return parseZtag(result.stdout)[0] ?? null;
  }
}

export function parseZtag(stdout: string): Record<string, string>[] {
  const records: Record<string, string>[] = [];
  let current: Record<string, string> = {};

  for (const line of stdout.split(/\r?\n/)) {
    if (line.trim() === "") {
      if (Object.keys(current).length > 0) {
        records.push(current);
        current = {};
      }
      continue;
    }
    const match = /^\.\.\. ([^ ]+) ?(.*)$/.exec(line);
    if (match) current[match[1]] = match[2] ?? "";
  }

  if (Object.keys(current).length > 0) records.push(current);
  return records;
}

function configFromInfo(info: Record<string, string>): PerforceConfig {
  return {
    port: info.serverAddress,
    user: info.userName,
    client: info.clientName,
    stream: info.clientStream,
  };
}

function isInside(path: string, root: string): boolean {
  const normalizedPath = normalizeLocal(path);
  const normalizedRoot = normalizeLocal(root);
  return normalizedPath === normalizedRoot || normalizedPath.startsWith(`${normalizedRoot}/`);
}

function normalizeLocal(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/g, "");
}

function ztagOrLineCount(stdout: string): number {
  const rows = parseZtag(stdout);
  if (rows.length > 0) return rows.length;
  return stdout.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
}

function actionStatus(action = ""): FileEntryStatus {
  switch (action) {
    case "edit":
      return "modified";
    case "add":
      return "added";
    case "delete":
    case "move/delete":
      return "deleted";
    case "move/add":
      return "renamed";
    default:
      return "modified";
  }
}

function relativeClientPath(path: string, root: string): string {
  const normalizedPath = normalizeLocal(path);
  const normalizedRoot = normalizeLocal(root);
  if (normalizedPath === normalizedRoot) return "";
  if (normalizedPath.startsWith(`${normalizedRoot}/`)) return normalizedPath.slice(normalizedRoot.length + 1);
  return normalizedPath;
}
