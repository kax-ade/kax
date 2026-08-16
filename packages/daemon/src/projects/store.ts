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

/**
 * A filesystem error, narrowed by the field that is actually read off it.
 *
 * `error instanceof Error` was true of everything and claimed a `code` that need not exist, which
 * left `code === "ENOENT"` as the only thing separating "no state file yet" from "there is a state
 * file and it cannot be read". That is one refactor away from returning `[]` for an `EACCES` and
 * then `save`-ing an empty project list over a file this process never managed to read.
 */
function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && typeof (error as NodeJS.ErrnoException).code === "string";
}
