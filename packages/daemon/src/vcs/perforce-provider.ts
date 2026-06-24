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
import { realP4Runner, type P4Runner, type P4RunResult } from "./p4-run.js";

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

  async defaultRef(projectPath: string, config?: unknown): Promise<string> {
    const stream = configStream(config);
    if (stream) return stream;
    const info = await this.info(projectPath);
    if (info?.clientStream) return info.clientStream;
    throw new Error("perforce client stream is unknown");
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

  async addWorktree(p: CreateWorktreeParams): Promise<ProviderWorktree> {
    const base = p.base ?? configStream(p.config) ?? await this.defaultRef(p.projectPath, p.config);
    const client = clientName(p.ref);
    assertP4Ok(await this.runner.run(["stream", "-t", "task", "-P", base, p.ref], { cwd: p.projectPath }), "p4 stream");

    const spec = await this.runner.run(["client", "-S", p.ref, "-o"], { cwd: p.projectPath });
    assertP4Ok(spec, "p4 client -o");
    const updatedSpec = clientSpec(spec.stdout, client, p.dest, p.ref);
    assertP4Ok(await this.runner.run(["client", "-i"], { cwd: p.projectPath, input: updatedSpec }), "p4 client -i");
    assertP4Ok(await this.runner.run(["-c", client, "sync"], { cwd: p.dest }), "p4 sync");
    return { ref: p.ref, path: p.dest, isPrimary: false };
  }

  async removeWorktree(p: RemoveWorktreeParams): Promise<void> {
    const client = clientName(p.ref);
    assertP4Ok(await this.runner.run(["-c", client, "revert", "//..."], { cwd: p.worktreePath }), "p4 revert");
    assertP4Ok(await this.runner.run(["client", "-d", client], { cwd: p.projectPath }), "p4 client -d");
    if (p.deleteRef) {
      assertP4Ok(await this.runner.run(["stream", "-d", p.ref], { cwd: p.projectPath }), "p4 stream -d");
    }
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

  async merge(p: MergeParams): Promise<MergeResult> {
    const client = clientName(p.into);
    assertP4Ok(await this.runner.run(["-c", client, "merge", "-S", p.ref, "-P", p.into], { cwd: p.worktreePath }), "p4 merge");
    assertP4Ok(await this.runner.run(["-c", client, "resolve", "-am"], { cwd: p.worktreePath }), "p4 resolve");

    const unresolved = await this.runner.run(["-c", client, "-ztag", "resolve", "-n"], { cwd: p.worktreePath });
    const unresolvedRows = unresolved.code === 0 ? parseZtag(unresolved.stdout) : [];
    if (unresolvedRows.length > 0) {
      await this.runner.run(["-c", client, "revert", "//..."], { cwd: p.worktreePath });
      return { ok: false, conflict: true };
    }

    const submit = await this.runner.run(["-c", client, "submit", "-d", `merge ${p.ref}`], { cwd: p.worktreePath });
    return submit.code === 0 ? { ok: true } : { ok: false, message: p4Message(submit) };
  }

  async currentRef(worktreePath: string, config?: unknown): Promise<string> {
    return this.defaultRef(worktreePath, config);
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

function configStream(config: unknown): string | undefined {
  return isRecord(config) && typeof config.stream === "string" ? config.stream : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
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

function clientName(ref: string): string {
  return `cadre-${slug(ref)}`;
}

function slug(ref: string): string {
  return ref.replace(/^\/+/, "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "stream";
}

function clientSpec(spec: string, client: string, root: string, stream: string): string {
  let next = spec.trimEnd();
  next = setSpecField(next, "Client", client);
  next = setSpecField(next, "Root", root);
  next = setSpecField(next, "Stream", stream);
  return `${next}\n`;
}

function setSpecField(spec: string, field: string, value: string): string {
  const line = `${field}: ${value}`;
  const pattern = new RegExp(`^${field}:.*$`, "m");
  return pattern.test(spec) ? spec.replace(pattern, line) : `${line}\n${spec}`;
}

function assertP4Ok(result: P4RunResult, command: string): void {
  if (result.code === 0) return;
  throw new Error(`${command} failed: ${p4Message(result)}`);
}

function p4Message(result: P4RunResult): string {
  return [result.stderr, result.stdout].map((part) => part.trim()).filter(Boolean).join("\n");
}
