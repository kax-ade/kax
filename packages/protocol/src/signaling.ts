import { z } from "./zod.js";
import { MachineId, UserId } from "./primitives.js";

// ---- SDP/ICE bodies ----
export const SignalOffer = z.object({ kind: z.literal("offer"), sdp: z.string().min(1) });
export const SignalAnswer = z.object({ kind: z.literal("answer"), sdp: z.string().min(1) });
export const SignalIce = z.object({
  kind: z.literal("ice"),
  candidate: z.string(), // "" allowed = end-of-candidates
  sdpMid: z.string().optional(),
  sdpMLineIndex: z.number().int().nonnegative().optional(),
});
export const SignalBody = z.discriminatedUnion("kind", [SignalOffer, SignalAnswer, SignalIce]);
export type SignalBody = z.infer<typeof SignalBody>;

/** Routed like RelayFrame: pair-scoped, relay-stamped sender, daemon-targeted reply. */
export const SignalMessage = z.object({
  type: z.literal("relay.signal"),
  machineId: MachineId,
  peerId: z.string().min(1), // per-connection id chosen by the offering client
  senderUserId: UserId.optional(), // relay-stamped on client->machine (always overwritten)
  targetUserId: UserId.optional(), // daemon-set on machine->client; relay routes to user:<id>
  relayOnly: z.boolean().optional(), // 4c privacy mode hint; honored in 4c
  body: SignalBody,
});
export type SignalMessage = z.infer<typeof SignalMessage>;

// ---- ICE servers (GET /ice-servers) ----
export const IceServer = z.object({
  urls: z.array(z.string().min(1)).min(1),
  username: z.string().optional(),
  credential: z.string().optional(),
});
export type IceServer = z.infer<typeof IceServer>;

export const IceServersResponse = z.object({
  iceServers: z.array(IceServer),
  ttlSeconds: z.number().int().positive(),
});
export type IceServersResponse = z.infer<typeof IceServersResponse>;
