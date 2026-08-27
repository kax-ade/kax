import type { EventKind } from "@cadre/protocol";

/**
 * One entry of a normalized session log: a protocol event kind plus its payload.
 *
 * The only type this package still owns. The adapter interfaces that used to sit beside it
 * (`AgentAdapter`, `AgentSession`, `SpawnOptions`, `PtyChannel`, `ApprovalDecider`) described
 * *driving* a vendor process, which is Rust's job now — they moved to `packages/daemon`, the
 * last TypeScript consumer, and die with it. See DESIGN.md §4.2.
 */
export type NormalizedEvent = {
  kind: EventKind;
  data: unknown;
  /**
   * When the **vendor** says this happened, as an RFC 3339 UTC instant — absent when the record it
   * came from carried nothing readable as one.
   *
   * This package normalizes exactly one kind of source: a vendor transcript being *replayed*, from
   * an archive decrypted in the reader's own browser. So there is no live arrival time to fall back
   * on and no clock worth asking — the file is the only witness to when any of it happened, and
   * until this existed the archive reader stamped every event of every archived session
   * `new Date(0)`, i.e. 1970-01-01 (issue #455). #447's time separators then had no calendar-day
   * change and no hour-long gap to find anywhere in the transcript, which is exactly what "I cannot
   * see them for old session" reported.
   *
   * **An instant, never words.** Formatting needs the reader's locale and timezone, and both belong
   * in the UI — see `CadreTimeDividerData` in the client's transcript converter.
   *
   * Optional, because absence is an ordinary state rather than a failure: Claude's seven metadata
   * record types carry no `timestamp` (all seven are records this package drops anyway), and a
   * record whose stamp this build cannot parse degrades to the same absence rather than to a string
   * `SessionEventMsg.ts` would refuse.
   */
  occurredAt?: string;
};
