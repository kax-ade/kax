import { AdapterRegistry, SessionManager } from "cadred";
import { ClaudeAdapter, CodexSdkAdapter, CodexAppServerAdapter } from "@cadre/adapter";

/** Registry with the three real adapters. Constructing them has no side effects (no session is started). */
export function createAdapterRegistry(): AdapterRegistry {
  const registry = new AdapterRegistry();
  registry.register(new ClaudeAdapter());
  registry.register(new CodexSdkAdapter());
  registry.register(new CodexAppServerAdapter());
  return registry;
}

export function createSessionHost(): SessionManager {
  return new SessionManager({ registry: createAdapterRegistry() });
}
