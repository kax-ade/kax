import { z } from "./zod.js";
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
const BinaryFrameHeaderShape = z.object({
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
  /**
   * Terminal geometry, for the one payload that is a *screen* rather than a stream: a snapshot.
   *
   * This header was a closed schema with nowhere to put these, which is the whole reason the
   * snapshot — the single largest frame in a terminal channel, a whole ring-load where an output
   * frame is one redraw — stayed on the base64 path while every delta after it moved to bytes.
   *
   * **Optional, and meaningless on anything but a snapshot frame.** They are not a general extension
   * point: `contentType` is where an advisory description of a payload belongs. They are here because
   * a snapshot's bytes are uninterpretable without the size a viewer letterboxes against, so shipping
   * them separately would mean a client had to correlate two frames to render one screen.
   *
   * Bounded exactly as {@link TerminalAxis} and the shell's `Cols`/`Rows` are, and for the same
   * reason: a header is parsed before anything has been authorized, and a renderer allocating a grid
   * from an unbounded number is a caller choosing how much a client allocates.
   */
  cols: z.number().int().positive().max(1000).optional(),
  rows: z.number().int().positive().max(1000).optional(),
  /**
   * The ring dropped bytes the snapshot would otherwise have started from, so the screen is a best
   * effort. Carries `PtySnapshot.truncated` / `ShellSnapshot.truncated` on the byte path.
   */
  truncated: z.boolean().optional(),
});

/**
 * A shell terminal's bytes may **never** carry a session id.
 *
 * `sessionId` is documented above as the relay's routing scope, and a plain shell terminal has no
 * session — so a frame that names both a shell operation and a session is asking to be routed by
 * somebody else's session membership. The daemon never builds one (`PtyBridge` omits the field for a
 * shell target), and this is what makes that a property of the *protocol* rather than of one
 * emitter: an inbound frame claiming the combination is refused at the boundary, before any handler
 * reads either field.
 *
 * Keyed on the `shell.` prefix rather than one literal, so a later shell operation inherits the rule
 * instead of having to remember it.
 */
export const BinaryFrameHeader = BinaryFrameHeaderShape.superRefine((header, ctx) => {
  if (!header.type.startsWith("shell.") || header.sessionId === undefined) return;
  ctx.addIssue({
    code: z.ZodIssueCode.custom,
    path: ["sessionId"],
    message: "a shell frame has no session: sessionId is the relay's routing scope and must be absent",
  });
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
