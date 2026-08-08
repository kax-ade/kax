import { z } from "zod";
import { MachineId, RequestId, SessionId } from "./primitives.js";

/**
 * The metadata that travels with a bulk payload.
 *
 * This is the *only* part of a binary frame that is schema-validated; the payload after it is
 * opaque bytes and is never parsed. `requestId` is what correlates the bytes with the text command
 * that asked for them — the same `requestId` that already threads through `fs.listDir`, `fs.roots`
 * and `project.add`.
 *
 * `type` is a free-form namespaced string rather than an enum so a new bulk operation does not
 * require a protocol release on both ends: an unrecognised `type` is dropped by the receiver
 * exactly as an unrecognised text frame is. See the compatibility policy
 * (`docs/superpowers/specs/2026-08-08-runtime-transport-distribution-decisions.md` §8).
 */
export const BinaryFrameHeader = z.object({
  /** Namespaced operation, e.g. `"fs.readFile.chunk"`. */
  type: z.string().min(1),
  /** Correlates with the text command that requested this payload. */
  requestId: RequestId,
  machineId: MachineId.optional(),
  /** Present when the payload belongs to one session — also the relay routing scope. */
  sessionId: SessionId.optional(),
  /** 0-based chunk index within one `requestId`. Absent means "the whole payload". */
  seq: z.number().int().nonnegative().optional(),
  /** Set on the last chunk of a `requestId`. */
  final: z.boolean().optional(),
  /** Payload media type, e.g. `"application/octet-stream"`. Advisory. */
  contentType: z.string().min(1).optional(),
  /**
   * Terminal error for this `requestId`. When set the payload is empty and no further frames
   * follow — this is where P2's errno -> FileSystemProviderError mapping travels (§3).
   */
  error: z.string().min(1).optional(),
});
export type BinaryFrameHeaderMsg = z.infer<typeof BinaryFrameHeader>;

/**
 * A binary frame rendered as a text frame, for transports that cannot carry raw bytes.
 *
 * Both relay paths are such transports today: `RelayFrame.ciphertext` is `z.string()` and the relay
 * re-validates every frame it forwards, and `@cadre/crypto`'s `secretboxSeal` seals a UTF-8 string.
 * So over the relay socket and over a WebRTC data channel the payload is base64 inside the existing
 * sealed envelope — correct, but without the 2.6x saving the direct-WebSocket path gets. See §8.
 */
export const BinaryEnvelope = z.object({
  type: z.literal("binary.frame"),
  header: BinaryFrameHeader,
  /** Standard base64 (RFC 4648 §4) of the payload bytes. Empty string means an empty payload. */
  payloadB64: z.string(),
});
export type BinaryEnvelopeMsg = z.infer<typeof BinaryEnvelope>;
