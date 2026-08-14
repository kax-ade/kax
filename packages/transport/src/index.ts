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
export { canReceiveBinaryFrames } from "./session-transport.js";
export type { SessionTransport, TransportCloseInfo, TransportInfo } from "./session-transport.js";
export { RelayTransportClient, relayAuthenticate, type RelayIdentity, type RelayTransportClientOptions } from "./relay-client.js";
export {
  MultiMachineTransport,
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
