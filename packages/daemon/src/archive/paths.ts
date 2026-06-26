import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface ClaudePathOptions {
  projectsRoot?: string;
}

export interface CodexPathOptions {
  sessionsRoot?: string;
}

export function claudeProjectsRoot(): string {
  return join(homedir(), ".claude", "projects");
}

export function codexSessionsRoot(): string {
  return join(homedir(), ".codex", "sessions");
}

export function claudeProjectHashFor(cwd: string): string {
  return cwd.replace(/[:\\/.]/g, "-");
}

export async function reconstructClaudePath(newSessionId: string, cwd: string, options: ClaudePathOptions = {}): Promise<string> {
  const dir = join(options.projectsRoot ?? claudeProjectsRoot(), claudeProjectHashFor(cwd));
  await mkdir(dir, { recursive: true });
  return join(dir, `${newSessionId}.jsonl`);
}

export async function reconstructCodexPath(newSessionId: string, now: Date, options: CodexPathOptions = {}): Promise<string> {
  const y = String(now.getUTCFullYear());
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  const d = String(now.getUTCDate()).padStart(2, "0");
  const ts = now.toISOString().replace(/[:.]/g, "-");
  const path = join(options.sessionsRoot ?? codexSessionsRoot(), y, m, d, `rollout-${ts}-${newSessionId}.jsonl`);
  await mkdir(dirname(path), { recursive: true });
  return path;
}
