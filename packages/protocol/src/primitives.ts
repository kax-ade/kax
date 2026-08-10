import { z } from "zod";

export const Vendor = z.enum(["claude", "codex"]);
export type Vendor = z.infer<typeof Vendor>;

export const SessionId = z.string().min(1);
/**
 * The durable half of the conversation/binding split (design §2).
 *
 * `sessionId` names the *live handle* a client attaches to; `conversationId` names the thread that
 * survives every rebind — a model change, a mode change, and later a vendor change. They are
 * distinct ids rather than one, because a conversation outlives the daemon process that is
 * currently executing it and must be joinable to persisted metadata after a restart.
 */
export const ConversationId = z.string().min(1);
export const UserId = z.string().min(1);
export const MachineId = z.string().min(1);
export const RequestId = z.string().min(1);
export const ClientMsgId = z.string().min(1);
export const DisplayName = z.string().min(1);

export const Timestamp = z.string().datetime({ offset: true });

export const Role = z.enum(["owner", "collaborator", "observer"]);
export type Role = z.infer<typeof Role>;

export const ProjectId = z.string().min(1);
export const WorktreeId = z.string().min(1);
