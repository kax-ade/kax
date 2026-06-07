import type { Vendor, EventKind } from "@cadre/protocol";

export type NormalizedEvent = { kind: EventKind; data: unknown };

export interface AdapterCapabilities {
  interactiveApprovals: boolean;
}

export interface SpawnOptions {
  cwd: string;
  args?: Record<string, unknown>;
}

export interface AgentSession {
  readonly events: AsyncIterable<NormalizedEvent>;
  send(text: string): Promise<void>;
  respondPermission(
    requestId: string,
    decision: "allow" | "deny",
    scope: "once" | "session",
  ): Promise<void>;
  stop(): Promise<void>;
}

export interface AgentAdapter {
  readonly id: string;
  readonly vendor: Vendor;
  readonly capabilities: AdapterCapabilities;
  start(opts: SpawnOptions): Promise<AgentSession>;
}
