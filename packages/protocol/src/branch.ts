import { z } from "./zod.js";
import { MachineId, RequestId, SessionId, Vendor } from "./primitives.js";

/**
 * # `session.branch` — start a new chat from a point in an existing one (#1027)
 *
 * "Branch in new chat": the conversation up to a chosen message is carried into a **new** session,
 * optionally on another provider, model, machine or folder. The source session is never touched —
 * this is not the in-place vendor switch (rebind T2/T3) that #752 kept out of the alpha, and not
 * the archive fork of #875, which copies a whole archived transcript.
 *
 * ## Two methods, chosen by the daemon
 *
 * - **`fork`** — same vendor, same machine: the vendor's own fork, cut at the branch point.
 *   Claude: `--resume <id> --resume-session-at <uuid> --fork-session`; Codex: app-server
 *   `thread/fork { lastTurnId }`. Byte-faithful, and the new chat's history is the vendor's.
 * - **`seeded`** — anything else (another vendor, another machine, or a cut the vendor cannot make):
 *   a new session whose first message carries a delimited transcript of the conversation so far,
 *   budgeted to the target model, older turns elided with a marker when it does not fit.
 *
 * ## Where the branch point is
 *
 * At **turn** granularity, which is also how the transcript view groups messages: an assistant
 * message means "through the end of its turn", a user message means "up to, not including, that
 * prompt" — the client pre-fills the prompt as the follow-up so the user can edit and resend it.
 * The point is named by the `seq` the client already keys the message on, in whichever of the two
 * `seq` spaces it came from (see `SessionHistoryEvent.seq`); the daemon resolves it against the
 * vendor transcript on disk, so nothing after the point can reach the branch.
 *
 * ## Permissions
 *
 * Read access to the source (any machine role, the `session.history` gate) **and** the spawn right
 * on the target (#867's table, the `session.spawn` gate), both enforced by the daemon. A
 * cross-machine branch is two commands: `session.branchExport` to the source machine under the
 * caller's read right, then `session.branch` with that `seed` to the target under the caller's
 * spawn right. The target treats the seed as text the caller supplied — exactly what they could
 * have pasted as a first message — so neither machine grants anything it did not already.
 */

/** Which of the two `seq` spaces a {@link BranchPoint} is in. */
export const BranchSeqSpace = z.enum(["live", "history"]);
export type BranchSeqSpace = z.infer<typeof BranchSeqSpace>;

/** Which side of its turn the chosen message is on. */
export const BranchSide = z.enum(["user", "assistant"]);
export type BranchSide = z.infer<typeof BranchSide>;

export const BranchPoint = z.object({
  /** `live` for an event from the replay ring (`session.event`), `history` for a `session.history` page. */
  space: BranchSeqSpace,
  /** The `seq` of one of the chosen message's events, as the client received it. */
  seq: z.number().int().nonnegative(),
  /**
   * `assistant`: keep the whole turn this message belongs to. `user`: keep everything before this
   * prompt, and not the prompt itself.
   */
  side: BranchSide,
});
export type BranchPoint = z.infer<typeof BranchPoint>;

/** How a branch was made — see the module doc. */
export const BranchMethod = z.enum(["fork", "seeded"]);
export type BranchMethod = z.infer<typeof BranchMethod>;

/** Ceiling on a seed's text: 2 MiB of UTF-8-ish characters, far above any model's budget. */
export const BRANCH_SEED_MAX_CHARS = 2 * 1024 * 1024;

/**
 * The conversation so far, rendered for a new session on another vendor or machine.
 *
 * Produced by the **source** daemon (`session.branchExport`), carried by the client to the target
 * (`session.branch.seed`). Opaque to the client beyond display.
 */
export const BranchSeed = z.object({
  /** The delimited block the new session's first message opens with. */
  text: z.string().max(BRANCH_SEED_MAX_CHARS),
  /** Turns in the conversation up to the branch point. */
  turns: z.number().int().nonnegative(),
  /** Turns elided from the front to fit the target's budget. `0` when nothing was. */
  omittedTurns: z.number().int().nonnegative(),
  /** Some content was shortened or omitted — the user is warned. */
  truncated: z.boolean(),
  /** The source session's title when it had one, for the new session's provenance line. */
  sourceTitle: z.string().max(200).optional(),
  sourceVendor: Vendor,
  sourceModel: z.string().min(1).optional(),
});
export type BranchSeed = z.infer<typeof BranchSeed>;

export const SessionBranch = z.object({
  type: z.literal("session.branch"),
  /** The machine the **new** session runs on; the command is sent there. */
  machineId: MachineId,
  /** Correlates the `session.lifecycle created` (or the refusal) exactly as `session.spawn`'s does. */
  requestId: RequestId,
  sourceSessionId: SessionId,
  /** The machine the source session is on. Absent means `machineId` — a same-machine branch. */
  sourceMachineId: MachineId.optional(),
  /** Absent means "from the latest message": the whole conversation. */
  at: BranchPoint.optional(),
  vendor: Vendor,
  model: z.string().min(1).optional(),
  /** The folder the new session runs in. Absent means the source's cwd (same machine only). */
  cwd: z.string().min(1).optional(),
  /** Sent as the new session's first message, after the seed when there is one. */
  followUp: z.string().optional(),
  /** Requires seed. Reserve its history for a subsequent session.input; send no automatic prompt. */
  deferInput: z.boolean().optional(),
  /** Stop and suspend a managed same-machine source, then branch its latest history. */
  providerSwitch: z.boolean().optional(),
  /** A durable source rewind reservation; only its initiator may consume it. */
  rewindRequestId: RequestId.optional(),
  /**
   * A frozen export from `session.branchExport`, including a same-machine provider-switch draft.
   * Present, the target never looks the source up (it cannot: the transcript is not here), and
   * the branch is `seeded` whatever the vendor.
   */
  seed: BranchSeed.optional(),
});
export type SessionBranchMsg = z.infer<typeof SessionBranch>;

export const SessionBranchExport = z.object({
  type: z.literal("session.branchExport"),
  /** The **source** machine. */
  machineId: MachineId,
  requestId: RequestId,
  sessionId: SessionId,
  at: BranchPoint.optional(),
  /** The vendor and model the seed is budgeted for. */
  vendor: Vendor,
  model: z.string().min(1).optional(),
});
export type SessionBranchExportMsg = z.infer<typeof SessionBranchExport>;

export const SessionBranchExportResult = z.object({
  type: z.literal("session.branchExport.result"),
  machineId: MachineId,
  requestId: RequestId,
  sessionId: SessionId,
  /** Present exactly when `error` is absent. */
  seed: BranchSeed.optional(),
  error: z.string().optional(),
  /** This machine supports deferred forks and input acceptance acknowledgements. */
  deferInputSupported: z.boolean().optional(),
  providerSwitchSupported: z.boolean().optional(),
});
export type SessionBranchExportResultMsg = z.infer<typeof SessionBranchExportResult>;

/**
 * What a branched session was branched from, on its `SessionSummary.branchedFrom`.
 *
 * Recorded by the daemon that ran the branch. For a same-machine branch it looked the source up
 * itself; for a cross-machine one `sessionId`/`machineId`/`title` are what the client reported,
 * which is display-only provenance and grants nothing.
 */
export const SessionBranchOrigin = z.object({
  /** Durable correlation for a virtual fork whose creation reply was lost. Display-only. */
  requestId: RequestId.optional(),
  sessionId: SessionId,
  machineId: MachineId,
  title: z.string().max(200).optional(),
  vendor: Vendor,
  model: z.string().min(1).optional(),
  method: BranchMethod,
  at: BranchPoint.optional(),
  /** Turns carried into the branch. */
  turns: z.number().int().nonnegative().optional(),
  /** The seed dropped or shortened content to fit — the header warns. */
  truncated: z.boolean().optional(),
});
export type SessionBranchOrigin = z.infer<typeof SessionBranchOrigin>;
