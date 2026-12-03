export { encodeFrame, decodeClientFrame, decodeDaemonFrame } from "./frame.js";
/**
 * The base64 the `binary.frame` text fallback needs, for a client that builds one itself.
 *
 * Browser-safe by construction - it prefers `Buffer` only where one exists and chunks its
 * `String.fromCharCode` otherwise - which is why it belongs on this entry point and not only on the
 * server-side index that pulls in `ws`.
 */
export { base64Encode, base64Decode } from "./binary-frame.js";
export { TransportClient, type ClientSocket, type SocketFactory } from "./client.js";
export type { SessionTransport, TransportCloseInfo, TransportInfo } from "./session-transport.js";
export {
  RelayCredentials, RelayTransportClient, relayAuthenticate, relayKeyProof, relayVerifyFailure, withKeyBindingProof, keyBindingTranscript, KEY_BINDING_PREFIX,
  relayChallengeNonce,
  type KeyBindingPurpose, RelayCredentialRefusedError,
  type RelayCredentialRefusal,
  type KeyAccessFailure, type RelayIdentity, type RelayTransportClientOptions,
  type MachineKeyChange, type MachineKeyPinStore,
} from "./relay-client.js";
export {
  createRelayWsSocket, relayWsUrl,
  RELAY_WS_CLOSE, RELAY_WS_PATH,
  type RelaySocket, type RelaySocketFactory, type RelayWebSocketFactory,
  type RelayWebSocketLike, type RelayWsSocketOptions,
} from "./relay-ws-socket.js";
export {
  MultiMachineTransport,
  attributeMachineRecords,
  DIAL_BASE_MS,
  DIAL_MAX_MS,
  type MachineDialChange,
  type MachineDialFailure,
  type MultiMachineTransportOptions,
} from "./multi-machine.js";
export { WebRTCDataPath, type ActiveDataPath, type WebRTCDataPathOptions } from "./webrtc/data-path.js";
export type { PeerFactory, PeerOptions, PeerRole, RtcDataPeer, SignalingChannel } from "./webrtc/types.js";
export { createBrowserPeer } from "./webrtc/browser-peer.js";
export {
  IDENTITY_TIMEOUT_MS, IDENTITY_TRANSCRIPT_PREFIX, identityProof, identityProofMatches, identityTranscript,
  loopbackPort, newChallengeNonce, type IdentityVerdict, type LoopbackCredentials,
} from "./identity.js";
