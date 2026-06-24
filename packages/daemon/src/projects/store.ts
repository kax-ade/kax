import { readFile, mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { ProjectInfo, type ProjectInfo as ProjectInfoMsg } from "@cadre/protocol";

export interface ProjectStore {
  load(): Promise<ProjectInfoMsg[]>;
  save(projects: ProjectInfoMsg[]): Promise<void>;
}

export class JsonProjectStore implements ProjectStore {
  constructor(private readonly path = join(homedir(), ".cadre", "state.json")) {}

  async load(): Promise<ProjectInfoMsg[]> {
    let raw: string;
    try {
      raw = await readFile(this.path, "utf8");
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") return [];
      throw error;
    }
    const state = JSON.parse(raw) as { projects?: unknown };
    return ProjectInfo.array().parse(state.projects);
  }

  async save(projects: ProjectInfoMsg[]): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    await writeFile(this.path, `${JSON.stringify({ projects }, null, 2)}\n`, "utf8");
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error;
}
