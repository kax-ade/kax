import {
  ATIF_SCHEMA_VERSION_PREFIX,
  AtifCadreEvent,
  AtifCadreRoot,
  AtifStep,
  EventKind,
  PORTABLE_TRANSCRIPT_ATIF_VERSION,
  PORTABLE_TRANSCRIPT_FORMAT,
  PORTABLE_TRANSCRIPT_VERSION,
  PortableTranscript,
  PortableTranscriptEvent,
} from "@cadre/protocol";
import type { NormalizedEvent } from "@cadre/adapter/normalize";
import { z } from "zod";

/**
 * Reading the **portable CADRE transcript** an archive carries beside the vendor's raw one.
 *
 * Two versions exist, and both are read:
 *
 * - **version 2**, what a daemon writes now: an ATIF trajectory (`packages/protocol/src/atif.ts`)
 *   whose `extra.cadre` objects carry the events, with the parts ATIF has members for *lifted* into
 *   those members. Reading it is putting the lifted parts back.
 * - **version 1**, what archives sealed before carry: the `cadre.portable-transcript` document of
 *   `packages/protocol/src/portable-history.ts`, a flat list of events.
 *
 * Either way the projection is already the reconstructed thread, so this does no vendor parsing at
 * all: it validates the envelope, keeps the events this build can render, and turns each one it
 * cannot into a bounded generic record that names the provider — never a guess through some
 * vendor's parser.
 */

/** The status phase an unrecognised projection event is drawn under; labelled in `levels.ts`. */
export const PORTABLE_UNKNOWN_PHASE = "portable_unknown_event";

/**
 * How much of an unrecognised event's payload is kept, in characters of its JSON. A namespaced event
 * from a provider this build has never heard of can carry anything, and the generic record is there
 * to say *that something happened*, not to dump an arbitrarily large blob into the transcript.
 */
export const PORTABLE_UNKNOWN_PREVIEW_CHARS = 2000;

/** What a reader learns about the projection beyond its events. */
export interface PortableTranscriptInfo {
  provider: string;
  revision: number;
  /** False when the daemon dropped the oldest events to keep the projection within its bound. */
  complete: boolean;
  omittedEvents: number;
}

export interface PortableTranscriptRead {
  events: NormalizedEvent[];
  info: PortableTranscriptInfo;
}

/** Why a decrypted projection could not be used. Every one of these falls back to a raw reader. */
export type PortableTranscriptRejection = "not-json" | "not-a-projection" | "newer-version";

export class PortableTranscriptError extends Error {
  constructor(public readonly reason: PortableTranscriptRejection, message: string) {
    super(message);
    this.name = "PortableTranscriptError";
  }
}

/**
 * The version-1 envelope, with `events` left unvalidated: one malformed or unfamiliar event must
 * cost that event, never the archive. Each is checked on its own below.
 */
const Envelope = PortableTranscript.omit({ events: true, evidence: true }).extend({
  events: z.array(z.unknown()),
});

/** The version-2 envelope, with `steps` left unvalidated for the same reason. */
const AtifEnvelope = z.object({
  schema_version: z.string(),
  steps: z.array(z.unknown()),
  extra: z.object({ cadre: AtifCadreRoot.omit({ evidence: true }) }),
});

/** One event as the decoder holds it before it is checked against {@link EventKind}. */
interface ProjectedEvent {
  seq: number;
  ts: string;
  kind: string;
  data: unknown;
}

/**
 * Decode one decrypted projection.
 *
 * @throws {PortableTranscriptError} for anything that is not a projection this build can read —
 * including one whose major version is newer than this build reads, which a reader must not
 * interpret by guessing.
 */
export function readPortableTranscript(text: string): PortableTranscriptRead {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new PortableTranscriptError("not-json", "the portable transcript is not JSON");
  }
  if (typeof parsed === "object" && parsed !== null && "schema_version" in parsed) {
    return readAtif(parsed);
  }
  return readVersion1(parsed);
}

function readVersion1(parsed: unknown): PortableTranscriptRead {
  if (typeof parsed === "object" && parsed !== null && "version" in parsed) {
    const version = (parsed as { version: unknown }).version;
    if (typeof version === "number" && version > PORTABLE_TRANSCRIPT_VERSION) {
      throw new PortableTranscriptError(
        "newer-version",
        `portable transcript version ${version} is newer than this build reads (${PORTABLE_TRANSCRIPT_VERSION})`,
      );
    }
  }
  const envelope = Envelope.safeParse(parsed);
  if (!envelope.success || envelope.data.format !== PORTABLE_TRANSCRIPT_FORMAT) {
    throw new PortableTranscriptError("not-a-projection", "the document is not a portable CADRE transcript");
  }
  const doc = envelope.data;
  const events: ProjectedEvent[] = [];
  for (const raw of doc.events) {
    const event = PortableTranscriptEvent.safeParse(raw);
    if (!event.success) continue;
    events.push({ seq: event.data.seq, ts: event.data.ts, kind: event.data.event.kind, data: event.data.event.data });
  }
  return {
    events: events.map((event) => toNormalized(event, doc.provider)),
    info: {
      provider: doc.provider,
      revision: doc.revision,
      complete: doc.coverage.complete,
      omittedEvents: doc.coverage.omittedEvents,
    },
  };
}

function readAtif(parsed: object): PortableTranscriptRead {
  const schemaVersion = (parsed as { schema_version: unknown }).schema_version;
  if (typeof schemaVersion === "string" && !schemaVersion.startsWith(ATIF_SCHEMA_VERSION_PREFIX)) {
    throw new PortableTranscriptError("newer-version", `${schemaVersion} is not an ATIF version this build reads`);
  }
  const version = (parsed as { extra?: { cadre?: { version?: unknown } } }).extra?.cadre?.version;
  if (typeof version === "number" && version > PORTABLE_TRANSCRIPT_ATIF_VERSION) {
    throw new PortableTranscriptError(
      "newer-version",
      `portable transcript version ${version} is newer than this build reads (${PORTABLE_TRANSCRIPT_ATIF_VERSION})`,
    );
  }
  const envelope = AtifEnvelope.safeParse(parsed);
  if (!envelope.success || envelope.data.extra.cadre.format !== PORTABLE_TRANSCRIPT_FORMAT) {
    // An ATIF trajectory some other producer wrote is not a CADRE projection.
    throw new PortableTranscriptError("not-a-projection", "the document is not a portable CADRE transcript");
  }
  const root = envelope.data.extra.cadre;
  const events: ProjectedEvent[] = [];
  for (const raw of envelope.data.steps) {
    const step = AtifStep.safeParse(raw);
    if (!step.success) continue;
    // Appended one at a time: a spread passes every record as an argument, and one step holding
    // enough of them overflows the stack and loses the whole projection.
    for (const event of stepEvents(step.data, raw)) events.push(event);
  }
  // The step grouping is ATIF's; the order is `session.history`'s. A stable sort keeps any tie as
  // written.
  events.sort((a, b) => a.seq - b.seq);
  return {
    events: events.map((event) => toNormalized(event, root.provider)),
    info: {
      provider: root.provider,
      revision: root.revision,
      complete: root.coverage.complete,
      omittedEvents: root.coverage.omittedEvents,
    },
  };
}

/**
 * Every event one step carries: on the step, on its tool calls, and on its observation results.
 *
 * `raw` is the step as parsed from JSON, before validation. A tool call's `arguments` are restored
 * from it rather than from the validated copy, because `z.record` rebuilds the object and drops an
 * own `__proto__` member, which a tool input can legitimately contain.
 */
function stepEvents(step: AtifStep, raw: unknown): ProjectedEvent[] {
  const rawCalls = (raw as { tool_calls?: unknown }).tool_calls;
  const out: ProjectedEvent[] = [];
  const take = (records: unknown[] | undefined, restore: (data: Record<string, unknown>, record: AtifCadreEvent) => void) => {
    for (const raw of records ?? []) {
      const record = AtifCadreEvent.safeParse(raw);
      if (!record.success) continue;
      out.push(restored(record.data, restore));
    }
  };
  take(step.extra?.cadre?.events, (data, record) => {
    const lift = record.lift;
    if (lift?.key === undefined) return;
    if (lift.to === "message") {
      const text = messageText(step.message, lift.index ?? 0);
      if (text !== undefined) data[lift.key] = text;
    } else if (lift.to === "reasoning" && step.reasoning_content !== undefined) {
      data[lift.key] = step.reasoning_content;
    }
  });
  for (const [index, call] of (step.tool_calls ?? []).entries()) {
    const rawArguments = Array.isArray(rawCalls)
      ? (rawCalls[index] as { arguments?: unknown } | undefined)?.arguments
      : undefined;
    take(call.extra?.cadre?.events, (data, record) => {
      if (record.lift?.to !== "tool_call") return;
      data.toolCallId = call.tool_call_id;
      data.name = call.function_name;
      if (record.lift.key === "input") data.input = rawArguments ?? call.arguments;
    });
  }
  for (const result of step.observation?.results ?? []) {
    take(result.extra?.cadre?.events, (data, record) => {
      if (record.lift?.to !== "observation") return;
      if (result.source_call_id !== undefined) data.toolCallId = result.source_call_id;
      if (record.lift.key !== undefined && result.content !== undefined) data[record.lift.key] = result.content;
    });
  }
  return out;
}

/**
 * Put a record's lifted member back. A lifted record's `data` is an object — the producer only lifts
 * out of one — so a record whose `data` is anything else is returned as it stands.
 */
function restored(
  record: AtifCadreEvent,
  restore: (data: Record<string, unknown>, record: AtifCadreEvent) => void,
): ProjectedEvent {
  let data = record.data;
  if (record.lift !== undefined) {
    const base = data ?? {};
    if (typeof base === "object" && base !== null && !Array.isArray(base)) {
      const copy = { ...(base as Record<string, unknown>) };
      restore(copy, record);
      data = copy;
    }
  }
  return { seq: record.seq, ts: record.ts, kind: record.kind, data };
}

/** The text a `message` lift names: the string itself, or part `index` of a content-part array. */
function messageText(message: unknown, index: number): string | undefined {
  if (typeof message === "string") return message;
  if (!Array.isArray(message)) return undefined;
  const part: unknown = message[index];
  if (typeof part !== "object" || part === null) return undefined;
  const text = (part as { text?: unknown }).text;
  return typeof text === "string" ? text : undefined;
}

function toNormalized(event: ProjectedEvent, provider: string): NormalizedEvent {
  const kind = EventKind.safeParse(event.kind);
  if (kind.success) {
    return { kind: kind.data, data: event.data, occurredAt: event.ts };
  }
  return {
    kind: "status",
    data: {
      phase: PORTABLE_UNKNOWN_PHASE,
      detail: { provider, kind: event.kind, preview: preview(event.data) },
    },
    occurredAt: event.ts,
  };
}

function preview(data: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(data) ?? "";
  } catch {
    text = String(data);
  }
  return text.length > PORTABLE_UNKNOWN_PREVIEW_CHARS
    ? `${text.slice(0, PORTABLE_UNKNOWN_PREVIEW_CHARS)}…`
    : text;
}
