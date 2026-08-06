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
  /** The vendor's own session/thread id, if the adapter can surface one (e.g. the
   * Codex thread id). The daemon claims these for discovery dedup. */
  readonly vendorSessionId?: string;
  /** Consumed byte offset of a file-tailing session, so the daemon can evict an
   * idle mirror's tailer and resume it later without re-emitting seen lines. */
  tailOffset?(): number;
}

export interface AgentAdapter {
  readonly id: string;
  readonly vendor: Vendor;
  readonly capabilities: AdapterCapabilities;
  start(opts: SpawnOptions): Promise<AgentSession>;
}
