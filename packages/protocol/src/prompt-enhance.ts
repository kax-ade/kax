import { z } from "./zod.js";
import { MachineId, RequestId, Vendor } from "./primitives.js";
import { openEnum, type OpenEnum } from "./open-enum.js";

/**
 * # Prompt enhancement (#1001)
 *
 * The composer's **Enhance prompt** action: the draft a person is writing is rewritten into a
 * clearer, more complete prompt for a coding agent, and handed back to the composer **for review**.
 * It is never sent anywhere by the daemon; the composer replaces its draft, keeps the original for a
 * one-step undo, and the person decides what to send.
 *
 * # Where it runs
 *
 * On the **machine**, with that machine's own vendor CLI and credentials, through the same adapter
 * path the provider probe (`machine.providers.probe`) uses. So it bills the machine owner's vendor
 * account, which is why it is gated like a spawn: owner or collaborator, never an observer. The
 * relay forwards these frames like every other machine command and cannot read them.
 *
 * # What it must never do
 *
 * Leave a chat behind. An enhancement is not a session: it takes no session id, emits no
 * `session.*` event, and the vendor's own persistence is switched off, so neither CADRE's list nor a
 * later mirror of `~/.claude` / `~/.codex` can show it.
 */

/** The longest custom instruction a machine stores. A paragraph, not a document. */
export const PROMPT_ENHANCEMENT_INSTRUCTION_MAX = 2000;

/**
 * How many characters of a draft the daemon enhances. Longer drafts are cut to this and the result
 * says so ({@link PromptEnhanceResult.truncated}), because a rewrite of a document-sized draft is
 * slow, expensive, and rarely what the button was pressed for.
 */
export const PROMPT_ENHANCE_DRAFT_MAX = 20000;

/** The longest draft the wire carries at all; anything above it is not a composer draft. */
export const PROMPT_ENHANCE_WIRE_MAX = 200000;

/**
 * One machine's prompt-enhancement settings, stored by its daemon in `~/.cadre/config.json`.
 *
 * `vendor` + `model` pick the model: `model` is a vendor model id (`claude-sonnet-5`,
 * `gpt-5.6-luna`, …), the same ids the new-chat model picker offers, or a custom one. Absent `model`
 * means the vendor's own default on that machine.
 */
export const PromptEnhancementSettings = z.object({
  enabled: z.boolean(),
  vendor: Vendor.optional(),
  model: z.string().min(1).max(200).optional(),
  /** Appended to the built-in instructions, e.g. "Answer in English" or "Prefer numbered steps". */
  instruction: z.string().max(PROMPT_ENHANCEMENT_INSTRUCTION_MAX).optional(),
});
export type PromptEnhancementSettingsMsg = z.infer<typeof PromptEnhancementSettings>;

/**
 * Why an enhancement did not produce text, or why a machine cannot run one right now.
 *
 * Open, so a newer daemon's reason reaches an older client as a word it can show rather than as a
 * frame that fails to parse.
 */
export const PROMPT_ENHANCE_ERROR_CODES = [
  /** The caller's role on this machine does not allow it (observer, or no role). */
  "refused",
  /** Prompt enhancement is switched off on this machine. */
  "disabled",
  /** Switched on, but no provider is chosen. */
  "no-model",
  /** The chosen provider's CLI is not available on this machine. */
  "provider-missing",
  /** The provider answered that it is not signed in / has no valid credential. */
  "not-signed-in",
  /** The provider does not serve the chosen model. */
  "model-unavailable",
  /** The provider did not answer in time. */
  "timeout",
  /** Too many enhancements are already running on this machine. */
  "busy",
  /** The provider answered with nothing usable. */
  "empty",
  /** Anything else; `message` carries the provider's own words. */
  "failed",
] as const;
export const PromptEnhanceErrorCode = openEnum(PROMPT_ENHANCE_ERROR_CODES);
export type PromptEnhanceErrorCode = OpenEnum<(typeof PROMPT_ENHANCE_ERROR_CODES)[number]>;

/** Read this machine's prompt-enhancement settings. Any role may read. */
export const MachinePromptEnhancementReadCmd = z.object({
  type: z.literal("machine.promptEnhancement.read"),
  machineId: MachineId,
  requestId: RequestId.optional(),
});
export type MachinePromptEnhancementReadCmdMsg = z.infer<typeof MachinePromptEnhancementReadCmd>;

/** Replace this machine's prompt-enhancement settings. **Owner only.** */
export const MachinePromptEnhancementWriteCmd = z.object({
  type: z.literal("machine.promptEnhancement.write"),
  machineId: MachineId,
  settings: PromptEnhancementSettings,
  /** {@link MachinePromptEnhancementResult.version}, with `MachineNameWriteCmd.expectedVersion`'s semantics. */
  expectedVersion: z.string().min(1).optional(),
  requestId: RequestId.optional(),
});
export type MachinePromptEnhancementWriteCmdMsg = z.infer<typeof MachinePromptEnhancementWriteCmd>;

/**
 * The answer to both `machine.promptEnhancement.*` commands, and the uncorrelated broadcast after a
 * write so every open window's composer shows or hides its Enhance action together.
 */
export const MachinePromptEnhancementResult = z.object({
  type: z.literal("machine.promptEnhancement.result"),
  machineId: MachineId,
  requestId: RequestId.optional(),
  settings: PromptEnhancementSettings,
  /** What to send back as `expectedVersion` on the next write. */
  version: z.string(),
  /**
   * Whether an enhancement can be attempted right now: enabled, a provider chosen, and that
   * provider's CLI launchable here. The composer shows its action only when this is true.
   */
  ready: z.boolean(),
  /** This daemon can draft tool-free plans with the configured model. Absent on older daemons. */
  planReview: z.boolean().optional(),
  /** This daemon also supports the separate text-only game-idea conversation purpose. */
  ideaChat: z.boolean().optional(),
  /** Why `ready` is false. Absent when it is true. */
  blocked: PromptEnhanceErrorCode.optional(),
});
export type MachinePromptEnhancementResultMsg = z.infer<typeof MachinePromptEnhancementResult>;

/**
 * **Rewrite a draft into a better prompt, on this machine.** Owner or collaborator only.
 *
 * Answered once with {@link PromptEnhanceResult}, correlated by `requestId` — which is therefore
 * required here, unlike the settings reads, because it is also what {@link PromptEnhanceCancelCmd}
 * names.
 */
export const PromptEnhanceCmd = z.object({
  type: z.literal("prompt.enhance"),
  /** The machine whose vendor CLI rewrites the draft: the session's, or the new chat's target. */
  machineId: MachineId,
  requestId: RequestId,
  draft: z.string().min(1).max(PROMPT_ENHANCE_WIRE_MAX),
  /** Absent keeps prompt rewriting. Structured assistance requires its advertised planReview or ideaChat capability. */
  purpose: z.enum(["plan", "idea"]).optional(),
  /** Plan and idea requests are admitted only against this machine settings version. */
  expectedSettingsVersion: z.string().max(200).optional(),
  /**
   * Optional context about where the prompt is going, e.g. "Claude Code session in ~/src/app".
   * Given to the model as background only; never copied into the result.
   */
  context: z.string().max(PROMPT_ENHANCEMENT_INSTRUCTION_MAX).optional(),
});
export type PromptEnhanceCmdMsg = z.infer<typeof PromptEnhanceCmd>;

/**
 * Cancel an enhancement this caller started. The daemon stops the vendor turn and answers the
 * original `prompt.enhance` with `outcome: "cancelled"`; an unknown or finished id is ignored.
 */
export const PromptEnhanceCancelCmd = z.object({
  type: z.literal("prompt.enhance.cancel"),
  machineId: MachineId,
  requestId: RequestId,
});
export type PromptEnhanceCancelCmdMsg = z.infer<typeof PromptEnhanceCancelCmd>;

/** The terminal answer to one `prompt.enhance`. */
export const PromptEnhanceResult = z.object({
  type: z.literal("prompt.enhance.result"),
  machineId: MachineId,
  requestId: RequestId,
  outcome: z.enum(["ok", "cancelled", "error"]),
  /** Echoed for structured assistance, so a rewrite or another purpose cannot be mistaken for its response. */
  purpose: z.enum(["plan", "idea"]).optional(),
  /** The rewritten prompt. Present exactly when `outcome` is `ok`. */
  text: z.string().optional(),
  /**
   * The draft was longer than {@link PROMPT_ENHANCE_DRAFT_MAX} characters and only its beginning
   * was enhanced. The composer warns, and undo still restores the whole original.
   */
  truncated: z.boolean().optional(),
  /** Which provider and model produced the answer (or failed to). */
  vendor: Vendor.optional(),
  model: z.string().optional(),
  /** Present exactly when `outcome` is `error`. */
  error: z
    .object({
      code: PromptEnhanceErrorCode,
      message: z.string(),
    })
    .optional(),
});
export type PromptEnhanceResultMsg = z.infer<typeof PromptEnhanceResult>;
