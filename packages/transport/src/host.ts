import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";

/** Identity a connection asserts via client.hello. Unauthenticated in Phase 3a. */
export interface CallerIdentity {
  userId: string;
  name: string;
}

/** Per-request channel + caller context for the originating connection only. */
export interface ReplyContext {
  /** Stable id for the originating connection (socket), for presence/attachment tracking. */
  connectionId: string;
  /** Identity asserted via client.hello, if the connection has sent one. */
  identity?: CallerIdentity;
  reply(event: DaemonEventMsg): void;
}

/** Minimal structural interface the transport server bridges (cadred's SessionManager satisfies it). */
export interface SessionHost {
  handle(command: ClientCommandMsg, ctx: ReplyContext): void;
  onEvent(handler: (event: DaemonEventMsg) => void): () => void;
  /** Called when a connection closes, so the host can drop its attachments/presence. */
  onDisconnect?(connectionId: string): void;
}
