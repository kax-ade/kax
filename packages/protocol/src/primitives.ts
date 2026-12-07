import { z } from "./zod.js";

/**
 * Which agent program executes a conversation.
 *
 * **A closed enum, and staying one** (ACP alignment design D8). Every entry here is a protocol
 * change shipped to all peers, which is the accepted cost; the benefit is that `VENDOR_MODES` stays
 * exhaustive and the compiler finds every switch site — transcript roots, executable resolution,
 * archive vendor, capability advertisement — instead of a `default:` arm quietly deciding what a
 * new vendor does. A catch-all arm at any of those sites gives the cost back and keeps none of the
 * benefit.
 *
 * `gemini` is the first ACP-driven entry and, by D11, the whole first batch: Gemini CLI is the only
 * agent with verified native in-tree ACP support (`packages/cli/src/acp/`), so CADRE spawns the
 * user's own `gemini` and needs no Node bridge — which is what keeps D3 ("no Node is bundled and
 * none is downloaded") intact. Further ACP agents arrive in later batches, paying D8's cost again.
 */
export const Vendor = z.enum(["claude", "codex", "gemini"]);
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
/**
 * The handle for one message waiting in a session's send queue.
 *
 * **Minted by the daemon, not by the client that queued it**, unlike {@link ClientMsgId}. The queue
 * is shared session state that every viewer sees and any of its members may name, so its ids have
 * to be unique across senders rather than merely unique to one client's counter.
 */
export const QueuedMessageId = z.string().min(1);
export const DisplayName = z.string().min(1);

export const Timestamp = z.string().datetime({ offset: true });

export const Role = z.enum(["owner", "collaborator", "observer"]);
export type Role = z.infer<typeof Role>;

export const ProjectId = z.string().min(1);
export const WorktreeId = z.string().min(1);

/**
 * Maximum number of session-to-session hops allowed before loop safety refuses further forwarding (#2063).
 */
export const MAX_SESSION_PEER_HOPS = 4;

/** Access level one session may be granted on another session (#2063). */
export const SessionPeerAccess = z.enum(["read", "write"]);
export type SessionPeerAccess = z.infer<typeof SessionPeerAccess>;

/**
 * How one session communicates with another (#2063):
 * - `fork` (default): requires read access on the target; forks it into a new session with zero
 *   inherited peer grants and delivers the prompt fire-and-forget.
 * - `write`: unconditionally requires an explicit `write` peer grant on the target; queues an
 *   attributed message into the target session fire-and-forget.
 */
export const SessionPeerMode = z.enum(["fork", "write"]);
export type SessionPeerMode = z.infer<typeof SessionPeerMode>;

/**
 * Who a workspace trusts with its sessions (DESIGN.md §10, issue #981).
 *
 * - `trusted` — the relay operator is trusted: TLS protects traffic in transit and the relay's
 *   authorization keeps members apart. The relay may hold and re-seal machine/archive keys.
 * - `private` — zero-trust, end-to-end encrypted mode: the relay holds no keys and sees only
 *   ciphertext, daemons and clients pin `private` locally against downgrade, and sharees are
 *   authorized only by an owner-root-signed share manifest.
 *
 * Optional on the read shapes so a relay that predates the field still parses; read an absent
 * value as `trusted` ({@link workspaceTrustMode}).
 */
export const WorkspaceTrustMode = z.enum(["trusted", "private"]);
export type WorkspaceTrustMode = z.infer<typeof WorkspaceTrustMode>;

/** A workspace's trust mode, reading a relay that predates the field as `trusted`. */
export function workspaceTrustMode(workspace: { trustMode?: WorkspaceTrustMode }): WorkspaceTrustMode {
  return workspace.trustMode ?? "trusted";
}
