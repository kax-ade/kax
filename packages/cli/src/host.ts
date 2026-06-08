import { homedir } from "node:os";
import { join } from "node:path";
import { AdapterRegistry, SessionManager, MirrorDiscovery } from "cadred";
import { ClaudeAdapter, CodexSdkAdapter, CodexAppServerAdapter, ClaudeTailAdapter, locateClaude, CodexTailAdapter, locateCodex } from "@cadre/adapter";

/** Registry with the three real adapters. Constructing them has no side effects (no session is started). */
export function createAdapterRegistry(): AdapterRegistry {
  const registry = new AdapterRegistry();
  registry.register(new ClaudeAdapter());
  registry.register(new CodexSdkAdapter());
  registry.register(new CodexAppServerAdapter());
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
}

export interface SessionHostHandle {
  manager: SessionManager;
  discovery?: MirrorDiscovery;
}

export function createSessionHost(options: SessionHostOptions = {}): SessionManager {
  return createSessionHostHandle(options).manager;
}

export function createSessionHostHandle(options: SessionHostOptions = {}): SessionHostHandle {
  const manager = new SessionManager({ registry: createAdapterRegistry() });
  if (!options.mirror) return { manager };
  const discovery = new MirrorDiscovery({
    manager,
    machineId: options.machineId ?? "local",
    sources: [
      { vendor: "claude", roots: [claudeProjectsRoot()], locate: locateClaude, adapter: new ClaudeTailAdapter() },
      { vendor: "codex", roots: [codexSessionsRoot()], locate: locateCodex, adapter: new CodexTailAdapter() },
    ],
  });
  return { manager, discovery };
}
