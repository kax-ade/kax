import { z } from "zod";
import { MachineId, SessionId, Timestamp } from "./primitives.js";

// ---- auth (REST) ----
export const PrincipalKind = z.enum(["user", "machine"]);
export type PrincipalKind = z.infer<typeof PrincipalKind>;

export const AuthChallengeRequest = z.object({ publicKey: z.string().min(1) });
export type AuthChallengeRequest = z.infer<typeof AuthChallengeRequest>;

export const AuthChallengeResponse = z.object({ challengeId: z.string(), nonce: z.string() });
export type AuthChallengeResponse = z.infer<typeof AuthChallengeResponse>;

export const AuthVerifyRequest = z.object({ challengeId: z.string(), signature: z.string() });
export type AuthVerifyRequest = z.infer<typeof AuthVerifyRequest>;

export const AuthVerifyResponse = z.object({
  token: z.string(),
  principal: z.object({ kind: PrincipalKind, id: z.string() }),
});
export type AuthVerifyResponse = z.infer<typeof AuthVerifyResponse>;

// ---- enrollment (REST) ----
export const InviteKind = z.enum(["user", "machine"]);
export type InviteKind = z.infer<typeof InviteKind>;

export const InviteCreateRequest = z.object({ kind: InviteKind });
export type InviteCreateRequest = z.infer<typeof InviteCreateRequest>;

export const InviteCreateResponse = z.object({
  code: z.string(),
  kind: InviteKind,
  expiresAt: Timestamp,
});
export type InviteCreateResponse = z.infer<typeof InviteCreateResponse>;

export const EnrollUserRequest = z.object({
  code: z.string(),
  publicKey: z.string().min(1),
  displayName: z.string().min(1),
});
export type EnrollUserRequest = z.infer<typeof EnrollUserRequest>;

export const EnrollMachineRequest = z.object({
  code: z.string(),
  publicKey: z.string().min(1),
  name: z.string().min(1),
});
export type EnrollMachineRequest = z.infer<typeof EnrollMachineRequest>;

// ---- registry (REST reads + socket events) ----
export const MachineInfo = z.object({
  machineId: MachineId,
  name: z.string(),
  online: z.boolean(),
  lastSeenAt: Timestamp,
});
export type MachineInfo = z.infer<typeof MachineInfo>;

export const RegistrySessionStatus = z.enum(["running", "ended", "error"]);
export type RegistrySessionStatus = z.infer<typeof RegistrySessionStatus>;

export const RegistrySession = z.object({
  sessionId: SessionId,
  machineId: MachineId,
  class: z.enum(["app-managed", "human-started"]),
  status: RegistrySessionStatus,
  encryptedMeta: z.string(), // opaque blob; relay never decrypts
  updatedAt: Timestamp,
});
export type RegistrySession = z.infer<typeof RegistrySession>;

export const RegistryMachineOnline = z.object({ type: z.literal("registry.machine.online"), machine: MachineInfo });
export const RegistryMachineOffline = z.object({ type: z.literal("registry.machine.offline"), machineId: MachineId });
export const RegistrySessionUpsert = z.object({ type: z.literal("registry.session.upsert"), session: RegistrySession });
export const RegistrySessionRemoved = z.object({ type: z.literal("registry.session.removed"), sessionId: SessionId });

export const RegistryEvent = z.discriminatedUnion("type", [
  RegistryMachineOnline, RegistryMachineOffline, RegistrySessionUpsert, RegistrySessionRemoved,
]);
export type RegistryEvent = z.infer<typeof RegistryEvent>;

// ---- daemon uplink (socket, machine -> relay) ----
export const UplinkHello = z.object({
  type: z.literal("uplink.hello"),
  sessions: z.array(RegistrySession),
});
export type UplinkHello = z.infer<typeof UplinkHello>;

export const UplinkSessionUpsert = z.object({ type: z.literal("uplink.session.upsert"), session: RegistrySession });
export type UplinkSessionUpsert = z.infer<typeof UplinkSessionUpsert>;

export const UplinkSessionRemoved = z.object({ type: z.literal("uplink.session.removed"), sessionId: SessionId });
export type UplinkSessionRemoved = z.infer<typeof UplinkSessionRemoved>;

export const UplinkMessage = z.discriminatedUnion("type", [UplinkHello, UplinkSessionUpsert, UplinkSessionRemoved]);
export type UplinkMessage = z.infer<typeof UplinkMessage>;
