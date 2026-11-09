/**
 * One human naming another inside a chat message.
 *
 * See `docs/superpowers/specs/2026-08-27-at-mentions-design.md`. A message carrying at least one of
 * these is **held**: the daemon logs it, badges the people it names, and does *not* hand it to the
 * agent. The first message that mentions nobody flushes the held ones into its own turn as labelled
 * context. So this type is not decoration on a string — its presence changes where the message goes.
 */

import { z } from "./zod.js";
import { DisplayName, UserId } from "./primitives.js";

/**
 * Offsets are in **Unicode scalar values**, not bytes and not UTF-16 code units.
 *
 * Three languages have to agree on what `start` counts, and each has a different natural unit: Rust
 * strings are UTF-8 bytes, JavaScript strings are UTF-16 code units, Go strings are bytes. Scalar
 * values are the one unit all three express first-class — `str::chars()`, `Array.from(s)`, `[]rune`
 * — so this is the only choice that does not make two of the three convert.
 *
 * The alternatives were worse in a way worth recording: with byte offsets an emoji in a display name
 * silently shifts every following span in the TypeScript renderer, and with UTF-16 offsets the same
 * emoji does it in Rust. Both fail only on non-ASCII input, which is exactly the input least likely
 * to be in a test.
 */
export const MentionOffset = z.number().int().nonnegative();

export const MentionRef = z.object({
  userId: UserId,
  /**
   * The mentioned person's display name **at the moment of mention**.
   *
   * A snapshot, and deliberately not the only copy of the name. A renderer that can resolve `userId`
   * against a live directory prefers the current name and paints it over `[start, start + len)`, so
   * a rename propagates to old messages; one that cannot — an archive opened in a browser tab, or a
   * mention minted on a different relay — falls back to this. Neither case can consult the other's
   * directory, which is why both a snapshot and an id are carried rather than one or the other.
   */
  name: DisplayName,
  /**
   * The relay whose namespace `userId` belongs to; absent for a daemon-local identity.
   *
   * A `userId` is **not** globally unique. It is minted by a relay, and one machine can be bound to
   * several relays at once, so the same session is reachable through relay A and relay B with
   * unrelated user namespaces on each side. Without this field a client on relay B would resolve
   * relay A's `u-2` against its own directory and confidently render the wrong person's name.
   */
  relayUrl: z.string().min(1).optional(),
  /** Where the `@…` run starts in the message text, in scalar values. See {@link MentionOffset}. */
  start: MentionOffset,
  /** How many scalar values the `@…` run covers, including the `@`. */
  len: z.number().int().positive(),
});
export type MentionRef = z.infer<typeof MentionRef>;

/**
 * Whether two spans overlap. A message whose mentions overlap is malformed: the renderer would have
 * to paint two names over the same characters, and there is no correct answer to which wins.
 */
export function spansOverlap(a: MentionRef, b: MentionRef): boolean {
  return a.start < b.start + b.len && b.start < a.start + a.len;
}

/**
 * The mentions of `text` that are structurally usable, in span order.
 *
 * **Dropping rather than refusing is the whole point.** These spans are computed by a client against
 * a roster that can be stale by the time the daemon reads them, so a mention that no longer makes
 * sense must cost the *mention*, never the message: a person's typed sentence disappearing because
 * somebody left the workspace a second earlier is a far worse failure than an `@` rendering as
 * plain text. The caller is expected to treat "every mention was dropped" as "this message mentions
 * nobody", which sends it to the agent normally — see the design's §6.1.
 *
 * `authorised` is applied here rather than by the caller so that the two reasons a mention can be
 * unusable — malformed and unauthorised — cannot drift apart into two code paths with two answers.
 */
export function usableMentions(
  text: string,
  mentions: readonly MentionRef[],
  authorised: (userId: string) => boolean = () => true,
): MentionRef[] {
  // Scalar values, matching MentionOffset. `text.length` would be UTF-16 units and would let a span
  // past the end of a string containing an emoji.
  const scalars = Array.from(text).length;
  const kept: MentionRef[] = [];
  for (const mention of [...mentions].sort((a, b) => a.start - b.start)) {
    if (mention.start + mention.len > scalars) continue;
    if (!authorised(mention.userId)) continue;
    if (kept.some((already) => spansOverlap(already, mention))) continue;
    kept.push(mention);
  }
  return kept;
}

/**
 * The text a mention covers, by its span.
 *
 * Exists so that no caller reaches for `text.slice(start, start + len)`, which is wrong for exactly
 * the inputs {@link MentionOffset} exists to get right: `slice` indexes UTF-16 code units, so one
 * emoji anywhere earlier in the message shifts the answer by one.
 */
export function mentionSlice(text: string, mention: MentionRef): string {
  return Array.from(text).slice(mention.start, mention.start + mention.len).join("");
}
