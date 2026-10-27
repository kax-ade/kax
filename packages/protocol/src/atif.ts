import { z } from "./zod.js";
import {
  PORTABLE_TRANSCRIPT_FORMAT,
  PortableExecutionEvidence,
  PortableTranscriptCoverage,
} from "./portable-history.js";
import { SessionId, Timestamp } from "./primitives.js";

/**
 * # The portable CADRE transcript, version 2: an ATIF trajectory
 *
 * Version 2 of the projection an archive seals beside the vendor's raw transcript
 * (`portable-history.ts` describes the role; version 1 is the `cadre.portable-transcript` document
 * defined there) is a document in the **Agent Trajectory Interchange Format**, Harbor's RFC 0001
 * (<https://docs.harborframework.com/agents/atif>). A trajectory any ATIF consumer can read — the
 * Harbor viewer, a dataset pipeline — instead of a format only CADRE understands.
 *
 * ## Everything CADRE knows that ATIF does not lives in `extra.cadre`
 *
 * ATIF has no field for a sender's identity, an approval, a plan, a goal, a stop reason, an MCP
 * status, a history `seq` or a projection's coverage, and Harbor's models reject every undeclared
 * key. So the document is valid ATIF, and every CADRE fact rides in the `extra` objects ATIF
 * provides, under one `cadre` key:
 *
 * - **root** `extra.cadre` — {@link AtifCadreRoot}: the projection's identity, coverage and
 *   execution evidence, i.e. everything a version-1 envelope carried.
 * - **step**, **tool call** and **observation result** `extra.cadre` — {@link AtifCadreEvents}: the
 *   CADRE events that object stands for.
 *
 * ## Lossless by construction: lift, never copy
 *
 * Every CADRE event appears in exactly one {@link AtifCadreEvent} record, carrying its `seq`, `ts`,
 * `kind` and `data`. Where ATIF has a field for part of an event — an assistant's text is a step
 * `message`, a tool call's name is `function_name`, a result's output is observation `content` —
 * that part is **moved** there and removed from the record's `data`, and the record's
 * {@link AtifLift} says where it went. A reader puts it back. So a fact is stored once, the ATIF
 * fields carry the real content for a reader that knows nothing of CADRE, and a CADRE reader
 * recovers exactly the events `session.history` serves — ordered by `seq`, because the ATIF step
 * grouping is not the event order.
 *
 * ## Steps
 *
 * - a `user_message` is a `user` step;
 * - an agent's output — text, reasoning, tool calls — is an `agent` step, opened anew after a user
 *   step, after any tool result (the model was called again) and for reasoning that follows output;
 *   a tool result is that step's observation, in whichever step holds its call;
 * - every other event is a `system` step whose `message` is a label, never content.
 *
 * ## Typed loosely where ATIF is a union
 *
 * ATIF's `message` and `content` are `string | ContentPart[]`, an undiscriminated union the Rust
 * generator cannot dispatch, so they are `unknown` here and the reader checks them. Unknown keys are
 * stripped as everywhere in this package, which is also what lets a newer ATIF minor add members.
 */

/** The ATIF version this build writes. v1.7 is the first with `extra` on tool calls and results. */
export const ATIF_SCHEMA_VERSION = "ATIF-v1.7";
/** A reader accepts any ATIF 1.x: the RFC's minors are additive, except where noted. */
export const ATIF_SCHEMA_VERSION_PREFIX = "ATIF-v1.";
/** The portable-transcript major version an ATIF projection is. Version 1 is not ATIF. */
export const PORTABLE_TRANSCRIPT_ATIF_VERSION = 2;

/** Where a lifted field of an event's `data` went. */
export const AtifLiftTarget = z.enum([
  /** The step's `message` — the whole string, or `message[index].text` when it is an array. */
  "message",
  /** The step's `reasoning_content`. */
  "reasoning",
  /** The tool call: `toolCallId` → `tool_call_id`, `name` → `function_name`, and `input` → `arguments` when `key` is `input`. */
  "tool_call",
  /** The observation result: `toolCallId` → `source_call_id` when it has one, `key` → `content`. */
  "observation",
]);
export type AtifLiftTarget = z.infer<typeof AtifLiftTarget>;

export const AtifLift = z.object({
  to: AtifLiftTarget,
  /** The `data` member that moved. For `tool_call`, `input` when the arguments are the input, else absent. */
  key: z.string().min(1).optional(),
  /** For `message` as a content-part array: which part. */
  index: z.number().int().nonnegative().optional(),
});
export type AtifLift = z.infer<typeof AtifLift>;

/**
 * One image or file an event carries, by reference into the bundle ({@link AtifCadreAsset}).
 *
 * `asset` names the bytes' address whenever they were seen; they are in `extra.cadre.assets` under
 * it unless `missing` says why not (`over-budget`, for one). An attachment whose bytes did not make
 * it is still listed, so a reader can say *an image was here* instead of presenting the turn as if
 * nothing had been pasted.
 */
export const AtifCadreAttachment = z.object({
  mediaType: z.string().min(1),
  /** A name to show: a document's title, a file's base name. Images usually have none. */
  name: z.string().optional(),
  /** Decoded size in bytes, when the bytes were seen at all. */
  size: z.number().int().nonnegative().optional(),
  /** The bundle address: lowercase hex SHA-256 of the bytes. */
  asset: z.string().min(1).optional(),
  /**
   * Why the bytes are not in the bundle: `too-large`, `over-budget`, `unreadable`, `remote`,
   * `malformed`. Open: a newer producer may name a reason this build has not heard of.
   */
  missing: z.string().min(1).optional(),
  /**
   * **In band**: the bytes were inside the event itself — a Claude tool result stringifies its image
   * blocks into `output` — and were moved to the bundle by replacing each quoted base64 string with
   * the quoted token `cadre-asset:sha256:<asset>`. A reader swaps the token back, so the event comes
   * out exactly as `session.history` serves it. When the asset is missing, the token becomes the
   * empty string, which no image renderer draws.
   */
  inband: z.boolean().optional(),
});
export type AtifCadreAttachment = z.infer<typeof AtifCadreAttachment>;

/** One CADRE event, minus whatever its {@link AtifLift} moved into an ATIF field. */
export const AtifCadreEvent = z.object({
  /** The `session.history` seq, as in version 1. Events are ordered by it, not by step. */
  seq: z.number().int().nonnegative(),
  ts: Timestamp,
  /** Open, as in version 1: a newer producer's kind is a generic row, not an unreadable archive. */
  kind: z.string().min(1),
  /** The vendor's own id for the source record, as version 1's `sourceId`. */
  sourceId: z.string().optional(),
  data: z.unknown().optional(),
  lift: AtifLift.optional(),
  /** The images and files this event carries. A reader adds the out-of-band ones to `data.attachments`. */
  attachments: z.array(AtifCadreAttachment).optional(),
  /**
   * The event is not in `session.history`: the bundle made it to carry media no event did — a
   * user record that was nothing but a pasted image. Always a `user_message` with empty text.
   */
  synthetic: z.boolean().optional(),
});
export type AtifCadreEvent = z.infer<typeof AtifCadreEvent>;

/**
 * One blob in the bundle, under its SHA-256 in `extra.cadre.assets`.
 *
 * The bundle is the sealed projection itself, so an asset is end-to-end encrypted exactly as the
 * history around it is, and the relay sees neither the bytes nor their hash. An ATIF image content
 * part names it as `images/<sha256>.<ext>`; exporting the bundle writes it to that path, which is
 * what makes the path resolve for an ATIF consumer.
 */
export const AtifCadreAsset = z.object({
  mediaType: z.string().min(1),
  size: z.number().int().nonnegative(),
  /** Standard base64 of the bytes. */
  data: z.string(),
});
export type AtifCadreAsset = z.infer<typeof AtifCadreAsset>;

/** `extra.cadre` on a step, tool call or observation result. */
export const AtifCadreEvents = z.object({
  events: z.array(z.unknown()),
});
export type AtifCadreEvents = z.infer<typeof AtifCadreEvents>;

/** `extra.cadre` on the trajectory: what a version-1 envelope carried, beside the ATIF document. */
export const AtifCadreRoot = z.object({
  format: z.literal(PORTABLE_TRANSCRIPT_FORMAT),
  version: z.number().int().positive(),
  provider: z.string().min(1),
  revision: z.number().int().positive(),
  producedAt: Timestamp,
  producer: z.object({
    name: z.string().min(1),
    reader: z.string().min(1),
  }),
  coverage: PortableTranscriptCoverage,
  evidence: z.array(PortableExecutionEvidence),
  /** The bundle's blobs, by SHA-256. Absent when the history carries no media. */
  assets: z.record(z.string(), AtifCadreAsset).optional(),
  /**
   * The subagents the session spawned, and how many of them the bundle holds. The ones it holds are
   * the trajectory's `subagent_trajectories`; the rest did not fit beside the history (the history
   * is never cut to make room for them) or their transcript was not on this machine at seal time.
   */
  subagents: z
    .object({
      embedded: z.number().int().nonnegative(),
      omitted: z.number().int().nonnegative(),
    })
    .optional(),
});
export type AtifCadreRoot = z.infer<typeof AtifCadreRoot>;

/**
 * ATIF `metrics` on an agent step: what the model calls behind the step consumed, as the vendor's
 * transcript recorded it. Token counts only: **no transcript records a cost**, and a cost computed
 * here from a price table would be a number CADRE made up, so `cost_usd` is never written.
 *
 * `prompt_tokens` includes the cached ones, as ATIF defines it — for Claude that is
 * `input + cache_creation_input + cache_read_input`, for Codex `input_tokens`, which already
 * includes `cached_input_tokens`. `completion_tokens` includes reasoning tokens.
 */
export const AtifMetrics = z.object({
  prompt_tokens: z.number().int().nonnegative().optional(),
  completion_tokens: z.number().int().nonnegative().optional(),
  cached_tokens: z.number().int().nonnegative().optional(),
  extra: z
    .object({
      /** Claude: the part of the prompt written to the cache by this call. */
      cache_creation_input_tokens: z.number().int().nonnegative().optional(),
      /** Codex: the part of the completion spent reasoning. */
      reasoning_output_tokens: z.number().int().nonnegative().optional(),
    })
    .optional(),
});
export type AtifMetrics = z.infer<typeof AtifMetrics>;

/** ATIF `final_metrics`: the steps' metrics summed, over the steps this document holds. */
export const AtifFinalMetrics = z.object({
  total_prompt_tokens: z.number().int().nonnegative().optional(),
  total_completion_tokens: z.number().int().nonnegative().optional(),
  total_cached_tokens: z.number().int().nonnegative().optional(),
  total_steps: z.number().int().nonnegative().optional(),
});
export type AtifFinalMetrics = z.infer<typeof AtifFinalMetrics>;

/** ATIF's link from the call that delegated to the subagent trajectory that did the work. */
export const AtifSubagentTrajectoryRef = z.object({
  /** Resolves against the root's `subagent_trajectories`. */
  trajectory_id: z.string().min(1),
  session_id: z.string().optional(),
});
export type AtifSubagentTrajectoryRef = z.infer<typeof AtifSubagentTrajectoryRef>;

export const AtifToolCall = z.object({
  tool_call_id: z.string(),
  function_name: z.string(),
  /** A JSON object; `{}` when the call's input was not one. */
  arguments: z.record(z.string(), z.unknown()),
  extra: z.object({ cadre: AtifCadreEvents.optional() }).optional(),
});
export type AtifToolCall = z.infer<typeof AtifToolCall>;

export const AtifObservationResult = z.object({
  source_call_id: z.string().optional(),
  /** `string | ContentPart[]`. */
  content: z.unknown().optional(),
  /** The subagent this call delegated to, when the bundle holds its trajectory. */
  subagent_trajectory_ref: z.array(AtifSubagentTrajectoryRef).optional(),
  extra: z.object({ cadre: AtifCadreEvents.optional() }).optional(),
});
export type AtifObservationResult = z.infer<typeof AtifObservationResult>;

export const AtifStepSource = z.enum(["system", "user", "agent"]);
export type AtifStepSource = z.infer<typeof AtifStepSource>;

export const AtifStep = z.object({
  /** 1, 2, 3, … with no gaps. */
  step_id: z.number().int().positive(),
  timestamp: Timestamp.optional(),
  source: AtifStepSource,
  /** Agent steps only. */
  model_name: z.string().optional(),
  /** Agent steps only. ATIF allows a number too; CADRE only ever has a vendor's name for it. */
  reasoning_effort: z.string().optional(),
  /** `string | ContentPart[]`; required, and may be the empty string. */
  message: z.unknown().optional(),
  /** Agent steps only. */
  reasoning_content: z.string().optional(),
  /** Agent steps only. */
  tool_calls: z.array(AtifToolCall).optional(),
  observation: z.object({ results: z.array(AtifObservationResult) }).optional(),
  /** Agent steps only, and only when the transcript recorded the calls' usage. */
  metrics: AtifMetrics.optional(),
  /**
   * How many model calls this step stands for, when the transcript says: an agent step is one call
   * whenever the vendor names its calls (Claude's message id, Codex's token count), so this is 1
   * unless two calls' output could not be told apart.
   */
  llm_call_count: z.number().int().nonnegative().optional(),
  extra: z
    .object({
      cadre: AtifCadreEvents.optional(),
      /** ATIF §VII: a compaction boundary. Its observation content is the summary that replaced the context. */
      context_management: z.object({ type: z.string(), boundary: z.string() }).optional(),
    })
    .optional(),
});
export type AtifStep = z.infer<typeof AtifStep>;

export const AtifAgent = z.object({
  name: z.string().min(1),
  version: z.string().min(1),
  model_name: z.string().optional(),
});
export type AtifAgent = z.infer<typeof AtifAgent>;

export const AtifTrajectory = z.object({
  schema_version: z.string().min(1),
  /** The CADRE session id. */
  session_id: SessionId.optional(),
  trajectory_id: z.string().optional(),
  agent: AtifAgent,
  /** At least one: ATIF requires it, so an empty history is one system step holding no events. */
  steps: z.array(AtifStep).min(1),
  /** Says in prose what `extra.cadre.coverage` says in numbers, for a reader that knows only ATIF. */
  notes: z.string().optional(),
  final_metrics: AtifFinalMetrics.optional(),
  /**
   * The subagents' own trajectories, each a complete trajectory of this same shape with a
   * `trajectory_id` its delegating call's `subagent_trajectory_ref` names. Typed loosely because the
   * shape is recursive, which the Rust and JSON Schema generators do not express; a reader checks
   * each one as a trajectory. CADRE's own reader renders the parent's history and does not read
   * these — they are for an ATIF consumer, and an export.
   */
  subagent_trajectories: z.array(z.unknown()).optional(),
  extra: z.object({ cadre: AtifCadreRoot }),
});
export type AtifTrajectory = z.infer<typeof AtifTrajectory>;
