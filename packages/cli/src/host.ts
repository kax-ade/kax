import { homedir } from "node:os";
import { join } from "node:path";
import {
  AdapterRegistry,
  GitProvider,
  JsonProjectStore,
  FsManager,
  MirrorDiscovery,
  NoneProvider,
  PerforceProvider,
  ProjectManager,
  SessionManager,
  VcsRegistry,
} from "cadred";
import { ClaudeAdapter, CodexSdkAdapter, CodexAppServerAdapter, ClaudeTailAdapter, locateClaude, CodexTailAdapter, locateCodex } from "@cadre/adapter";
import type { Vendor } from "@cadre/protocol";
import { defaultConfigDir } from "./pair.js";

/** Registry with the three real adapters. Constructing them has no side effects (no session is started). */
export function createAdapterRegistry(): AdapterRegistry {
  const registry = new AdapterRegistry();
  registry.register(new ClaudeAdapter());
  registry.register(new CodexSdkAdapter());
  registry.register(new CodexAppServerAdapter());
  return registry;
}

export function createVcsRegistry(): VcsRegistry {
  const registry = new VcsRegistry();
  registry.register(new GitProvider());
  registry.register(new PerforceProvider());
  registry.register(new NoneProvider());
  return registry;
}

export function claudeProjectsRoot(): string {
  return join(homedir(), ".claude", "projects");
}

export function codexSessionsRoot(): string {
  return join(homedir(), ".codex", "sessions");
}

export interface SessionHostOptions {
  /** Enable read-only mirroring of human-started sessions. Off by default so
   * tests do not scan the real home directory. */
  mirror?: boolean;
  machineId?: string;
  mirrorBindingId?: string;
  stateDir?: string;
  worktreeRoot?: string;
  adapterRegistry?: AdapterRegistry;
}

export interface SessionHostHandle {
  manager: SessionManager;
  availableVendors: () => Vendor[];
  discovery?: MirrorDiscovery;
  projectManager: ProjectManager;
  fsManager: FsManager;
}

export function createSessionHost(options: SessionHostOptions = {}): SessionManager {
  return createSessionHostHandle(options).manager;
}

export function createSessionHostHandle(options: SessionHostOptions = {}): SessionHostHandle {
  const stateDir = options.stateDir ?? defaultConfigDir();
  const worktreeRoot = options.worktreeRoot ?? join(stateDir, "worktrees");
  const statePath = join(stateDir, "state.json");
  const vcs = createVcsRegistry();
  const store = new JsonProjectStore(statePath);
  const projectManager = new ProjectManager({ vcs, store, worktreeRoot });
  const fsManager = new FsManager();
  const registry = options.adapterRegistry ?? createAdapterRegistry();
  const manager = new SessionManager({
    registry,
    resolveTarget: (target) => projectManager.resolveSpawnTarget(target),
  });
  const availableVendors = () => registry.availableVendors();
  if (!options.mirror) return { manager, availableVendors, projectManager, fsManager };
  const discovery = new MirrorDiscovery({
    manager,
    machineId: options.machineId ?? "local",
    bindingId: options.mirrorBindingId,
    sources: [
      { vendor: "claude", roots: [claudeProjectsRoot()], locate: locateClaude, adapter: new ClaudeTailAdapter() },
      { vendor: "codex", roots: [codexSessionsRoot()], locate: locateCodex, adapter: new CodexTailAdapter() },
    ],
  });
  return { manager, availableVendors, discovery, projectManager, fsManager };
}
