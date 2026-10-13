import {
  EventKind,
  PORTABLE_TRANSCRIPT_FORMAT,
  PORTABLE_TRANSCRIPT_VERSION,
  PortableTranscript,
  PortableTranscriptEvent,
} from "@cadre/protocol";
import type { NormalizedEvent } from "@cadre/adapter/normalize";
import { z } from "zod";

/**
 * Reading the **portable CADRE transcript** an archive carries beside the vendor's raw one
 * (`packages/protocol/src/portable-history.ts`).
 *
 * The projection is already the reconstructed thread, so this does no vendor parsing at all: it
 * validates the envelope, keeps the events this build can render, and turns each one it cannot into
 * a bounded generic record that names the provider — never a guess through some vendor's parser.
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
 * The envelope, with `events` left unvalidated: one malformed or unfamiliar event must cost that
 * event, never the archive. Each is checked on its own below.
 */
const Envelope = PortableTranscript.omit({ events: true, evidence: true }).extend({
  events: z.array(z.unknown()),
});

/**
 * Decode one decrypted projection.
 *
 * @throws {PortableTranscriptError} for anything that is not a projection this build can read —
 * including one whose major `version` is newer than {@link PORTABLE_TRANSCRIPT_VERSION}, which a
 * reader must not interpret by guessing.
 */
export function readPortableTranscript(text: string): PortableTranscriptRead {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new PortableTranscriptError("not-json", "the portable transcript is not JSON");
  }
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
  const events: NormalizedEvent[] = [];
  for (const raw of doc.events) {
    const event = PortableTranscriptEvent.safeParse(raw);
    if (!event.success) continue;
    events.push(toNormalized(event.data, doc.provider));
  }
  return {
    events,
    info: {
      provider: doc.provider,
      revision: doc.revision,
      complete: doc.coverage.complete,
      omittedEvents: doc.coverage.omittedEvents,
    },
  };
}

function toNormalized(event: PortableTranscriptEvent, provider: string): NormalizedEvent {
  const kind = EventKind.safeParse(event.event.kind);
  if (kind.success) {
    return { kind: kind.data, data: event.event.data, occurredAt: event.ts };
  }
  return {
    kind: "status",
    data: {
      phase: PORTABLE_UNKNOWN_PHASE,
      detail: { provider, kind: event.event.kind, preview: preview(event.event.data) },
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
