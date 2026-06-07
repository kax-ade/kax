import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";

/** Minimal structural interface the transport server bridges (cadred's SessionManager satisfies it). */
export interface SessionHost {
  handle(command: ClientCommandMsg): void;
  onEvent(handler: (event: DaemonEventMsg) => void): () => void;
}
