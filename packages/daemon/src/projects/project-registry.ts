import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { ProjectInfo, type ProjectInfo as ProjectInfoMsg } from "@cadre/protocol";
import type { VcsRegistry } from "../vcs/registry.js";
import type { ProjectStore } from "./store.js";

export interface ProjectRegistryDeps {
  vcs: VcsRegistry;
  store: ProjectStore;
  newId?: () => string;
  now?: () => string;
}

export class ProjectRegistry {
  private readonly vcs: VcsRegistry;
  private readonly store: ProjectStore;
  private readonly newId: () => string;
  private projects: ProjectInfoMsg[] = [];

  constructor(deps: ProjectRegistryDeps) {
    this.vcs = deps.vcs;
    this.store = deps.store;
    this.newId = deps.newId ?? (() => randomUUID());
  }

  async hydrate(): Promise<void> {
    this.projects = await this.store.load();
  }

  list(): ProjectInfoMsg[] {
    return [...this.projects];
  }

  get(projectId: string): ProjectInfoMsg | undefined {
    return this.projects.find((project) => project.projectId === projectId);
  }

  async add(machineId: string, path: string): Promise<ProjectInfoMsg> {
    const detection = await this.vcs.detect(path);
    const { provider, detect } = detection;
    const config = detect.config;
    const defaultRef = detect.defaultRef ?? (provider.capabilities.branches ? await provider.defaultRef(detect.root, config) : undefined);
    const project = ProjectInfo.parse({
      projectId: this.newId(),
      machineId,
      name: basename(detect.root) || detect.root,
      path: detect.root,
      vcs: {
        kind: provider.kind,
        capabilities: provider.capabilities,
        refKind: provider.refKind,
        config,
      },
      defaultRef,
      health: await provider.health(detect.root, config),
    });
    this.projects = [...this.projects, project];
    await this.persist();
    return project;
  }

  async remove(projectId: string): Promise<void> {
    this.projects = this.projects.filter((project) => project.projectId !== projectId);
    await this.persist();
  }

  private async persist(): Promise<void> {
    await this.store.save(this.projects);
  }
}
