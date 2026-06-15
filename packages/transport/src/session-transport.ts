import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";

export interface TransportInfo {
  mode: "direct" | "relay" | "p2p";
  relayOnly?: boolean;
}

/** The structural client surface session logic codes against - satisfied by both TransportClient and RelayTransportClient. */
export interface SessionTransport {
  connect(): Promise<void>;
  send(command: ClientCommandMsg): void;
  onEvent(handler: (event: DaemonEventMsg) => void): () => void;
  close(): Promise<void>;
  transportInfo?(): TransportInfo;
}
