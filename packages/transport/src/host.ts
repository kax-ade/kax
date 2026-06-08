import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";

/** Per-request channel back to the originating client only. */
export interface ReplyContext {
  reply(event: DaemonEventMsg): void;
}

/** Minimal structural interface the transport server bridges (cadred's SessionManager satisfies it). */
export interface SessionHost {
  handle(command: ClientCommandMsg, ctx: ReplyContext): void;
  onEvent(handler: (event: DaemonEventMsg) => void): () => void;
}
