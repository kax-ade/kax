import type { AgentAdapter } from "@cadre/adapter";
import type { Vendor } from "@cadre/protocol";

const DEFAULT_ADAPTER_BY_VENDOR: Record<Vendor, string> = {
  claude: "claude",
  codex: "codex-app-server",
};

export class AdapterRegistry {
  private readonly byId = new Map<string, AgentAdapter>();

  register(adapter: AgentAdapter): void {
    this.byId.set(adapter.id, adapter);
  }

  availableVendors(): Vendor[] {
    return [...new Set([...this.byId.values()].map((a) => a.vendor))].sort();
  }

  resolve(vendor: Vendor, adapterId?: string): AgentAdapter | undefined {
    const id = adapterId ?? DEFAULT_ADAPTER_BY_VENDOR[vendor];
    return this.byId.get(id);
  }
}
