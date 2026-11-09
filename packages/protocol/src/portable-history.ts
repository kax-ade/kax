import { z } from "./zod.js";
import { SessionId, Timestamp } from "./primitives.js";

/**
 * # The portable CADRE transcript
 *
 * What an encrypted archive carries **beside** the vendor's own transcript: the reconstructed,
 * visible history as CADRE's normalized events, sealed on the machine under the same per-archive
 * session key as the raw chunks. A browser renders it without a vendor-specific parser, so an
 * archive stays readable after the provider that wrote it is gone — or for a provider whose raw
 * format no browser reader understands at all. See
 * `docs/superpowers/specs/2026-10-13-plugin-composition-and-agent-providers.md`, "History and
 * archives".
 *
 * ## A projection, not a log
 *
 * The events are the **reconstructed** thread — the same ones `session.history` serves, through the
 * same vendor history readers — so a Claude rewind's abandoned drafts are already gone, and a
 * reader never needs to know the vendor's record graph. That is the whole difference from the raw
 * chunks, which are the vendor's file byte for byte and need a vendor parser to mean anything.
 *
 * ## Versioning
 *
 * **This document is version 1, and a daemon no longer writes it.** Version 2 is an ATIF trajectory
 * carrying the same events and the same envelope facts under `extra.cadre` (`atif.ts`). Readers
 * read both, because archives sealed before version 2 keep this one.
 *
 * - `format` names the document; a reader refuses anything else.
 * - `version` is the **major** version of this shape. A reader that sees a larger one than it
 *   knows must not guess: it falls back to a raw reader, or says the archive cannot be displayed.
 *   Additive members do not bump it — this schema strips unknown keys like every other.
 * - `revision` is which reconstruction of the history this is. A daemon seals a new revision when
 *   the history changed (a resumed session finalizing again); a later raw-reader fix may seal one
 *   explicitly. A reader shows the newest *confirmed* revision the relay hands it.
 *
 * ## Event kinds are open on purpose
 *
 * `event.kind` is a string here, not {@link EventKind}: a projection written by a newer daemon, or
 * by a third-party provider, may carry a namespaced kind (`acme.deploy`) this build has never
 * heard of. One unknown event must not make the whole archive unreadable, so a reader validates
 * events one at a time and renders an unknown one as a bounded generic record naming the provider.
 */
export const PORTABLE_TRANSCRIPT_FORMAT = "cadre.portable-transcript";
/** The major version this build writes and reads. */
export const PORTABLE_TRANSCRIPT_VERSION = 1;

export const PortableTranscriptEvent = z.object({
  /** The `session.history` seq: byte-offset space, monotonic, stable across revisions. */
  seq: z.number().int().nonnegative(),
  /** The vendor's own instant for the record, as `session.history` reports it. */
  ts: Timestamp,
  event: z.object({
    kind: z.string().min(1),
    data: z.unknown().optional(),
  }),
  /**
   * The source record this event came from, when the vendor has a stable id for one — Claude's
   * record `uuid`, Codex's turn id. What evidence and a future receipt refer to; never rendered.
   */
  sourceId: z.string().optional(),
});
export type PortableTranscriptEvent = z.infer<typeof PortableTranscriptEvent>;

/**
 * One execution the transcript records — a tool call and its result, or a Codex native command
 * completion — reduced to the facts provenance needs: a stable id, where in `events` its input and
 * output are, and whether it succeeded. The input and output themselves stay in `events`, once.
 *
 * `succeeded` is `null` when the transcript does not say (a call whose result never arrived, or a
 * result that carries no verdict). Absence of a verdict is never reported as success.
 */
export const PortableExecutionEvidence = z.object({
  executionId: z.string().min(1),
  /** `tool` for a `tool_call`/`tool_result` pair, `command` for a native command completion. */
  source: z.string().min(1),
  callSeq: z.number().int().nonnegative().optional(),
  resultSeq: z.number().int().nonnegative().optional(),
  succeeded: z.boolean().nullable(),
});
export type PortableExecutionEvidence = z.infer<typeof PortableExecutionEvidence>;

/**
 * How much of the source transcript the projection represents. `complete: false` is "there was
 * history this projection does not hold", never "there was none": a reader says so rather than
 * presenting the projection as the whole conversation.
 */
export const PortableTranscriptCoverage = z.object({
  complete: z.boolean(),
  /**
   * Size of the vendor transcript the projection was built from, in bytes. The daemon copies this
   * into the archive manifest as `ArchiveProjectionEntry.coversBytes`, which is what lets a reader
   * see that a resume has since appended history this revision does not hold.
   */
  sourceBytes: z.number().int().nonnegative(),
  /** Oldest events dropped to keep the projection within its size bound. */
  omittedEvents: z.number().int().nonnegative(),
});
export type PortableTranscriptCoverage = z.infer<typeof PortableTranscriptCoverage>;

export const PortableTranscript = z.object({
  format: z.literal(PORTABLE_TRANSCRIPT_FORMAT),
  version: z.number().int().positive(),
  /** The provider (today: vendor) id that produced the session — `claude`, `codex`, `gemini`, … */
  provider: z.string().min(1),
  revision: z.number().int().positive(),
  sessionId: SessionId,
  producedAt: Timestamp,
  /** Which program and which history reader built this revision. Diagnostic. */
  producer: z.object({
    name: z.string().min(1),
    reader: z.string().min(1),
  }),
  coverage: PortableTranscriptCoverage,
  events: z.array(PortableTranscriptEvent),
  evidence: z.array(PortableExecutionEvidence),
});
export type PortableTranscript = z.infer<typeof PortableTranscript>;
