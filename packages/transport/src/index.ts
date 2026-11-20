export type { SessionHost, ReplyContext, CallerIdentity, BinaryFrameMessage } from "./host.js";
export { encodeFrame, decodeClientFrame, decodeDaemonFrame } from "./frame.js";
export {
  BINARY_FRAME_MAGIC, BINARY_FRAME_PREFIX_BYTES, MAX_HEADER_BYTES,
  base64Decode, base64Encode, decodeBinaryFrame, encodeBinaryFrame, fromBinaryEnvelope,
  isBinaryFrame, toBinaryEnvelope, toBytes, toBytesAsync,
  type BinaryFrame,
} from "./binary-frame.js";
export { TransportServer, isLoopbackAddress, type TransportServerOptions } from "./server.js";
export { TransportClient, type BinaryCapableSocket, type ClientSocket, type SocketFactory } from "./client.js";
export {
  IDENTITY_TIMEOUT_MS, IDENTITY_TRANSCRIPT_PREFIX, identityProof, identityProofMatches, identityTranscript,
  loopbackPort, newChallengeNonce, type IdentityVerdict, type LoopbackCredentials,
} from "./identity.js";
export { canReceiveBinaryFrames } from "./session-transport.js";
export type { SessionTransport, TransportCloseInfo, TransportInfo } from "./session-transport.js";
export {
  RelayTransportClient, relayAuthenticate, relayKeyProof, relayVerifyFailure, withKeyBindingProof, keyBindingTranscript, KEY_BINDING_PREFIX,
  relayChallengeNonce,
  type KeyBindingPurpose, RelayCredentialRefusedError,
  type RelayCredentialRefusal,
  type KeyAccessFailure, type RelayIdentity, type RelayTransportClientOptions,
  type MachineKeyChange, type MachineKeyPinStore,
} from "./relay-client.js";
export {
  createRelayWsSocket, relayWsUrl,
  HEARTBEAT_INTERVAL_MS, HEARTBEAT_SESSION_ID, HEARTBEAT_TIMEOUT_MS,
  MAX_PENDING_ACKS, MAX_QUEUED_BYTES, MAX_QUEUED_MESSAGES,
  RELAY_WS_CLOSE, RELAY_WS_PATH, RETRY_BASE_MS, RETRY_MAX_MS,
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
export {
  BinaryChunkReassembler,
  CHUNK_PAYLOAD_BYTES,
  DEFAULT_MAX_MESSAGE_BYTES,
  MAX_CHUNK_SEQ,
  MAX_CHUNKED_TEXT_BYTES,
  MAX_DATACHANNEL_MESSAGE_BYTES,
  TRANSPORT_CHUNK,
  TRANSPORT_TEXT,
  chunkBinaryFrame,
  chunkTextFrame,
  exceedsMessageLimit,
  frameMayExceed,
  isTransportChunk,
  isTransportText,
  textFromFrame,
  utf8ByteLength,
  type ChunkOptions,
  type ChunkReassemblerLimits,
  type SealedFrameShape,
} from "./webrtc/chunking.js";
export type { PeerFactory, PeerOptions, PeerRole, RtcDataPeer, SignalingChannel } from "./webrtc/types.js";
