/**
 * Turning a stored {@link MentionRef} into something a reader can click.
 *
 * See `docs/superpowers/specs/2026-08-27-at-mentions-design.md` §5. Pure on purpose: every rule
 * below is a rule about *identity across relays*, which is the part most likely to be got wrong and
 * least likely to be noticed, so it belongs somewhere a table-driven test can drive it without a
 * store, a socket or a workbench.
 */

import type { MentionRef } from "@cadre/protocol";

/**
 * What a mention resolved to, and therefore how it renders.
 *
 * Three states rather than the obvious two, because "I cannot find this person" has two genuinely
 * different causes and they call for different sentences:
 *
 * - `linked` — this relay knows them. Hyperlink, live display name.
 * - `departed` — this relay's namespace, but nobody by that id: they left the workspace, or their
 *   share was revoked. Their *name* is still recoverable from the mention itself.
 * - `foreign` — the mention was minted on a **different relay**, whose user ids mean nothing here. A
 *   `userId` is not globally unique (`deriveServerId` keys on `{relayUrl, userId}`), and one machine
 *   can be bound to several relays at once, so resolving a foreign id against the local directory
 *   would confidently name the wrong person.
 */
export type MentionResolution =
  | { readonly state: "linked"; readonly userId: string; readonly display: string }
  | { readonly state: "departed"; readonly userId: string; readonly display: string }
  | { readonly state: "foreign"; readonly userId: string; readonly display: string; readonly relayUrl: string };

/** Somebody this client can name: the share roster and the presence list both reduce to this. */
export interface KnownUser {
  readonly userId: string;
  readonly name: string;
}

export interface MentionContext {
  /**
   * The relay this view is reached through, or `undefined` for a direct daemon connection.
   *
   * Compared against the mention's own `relayUrl` to decide `foreign`. Both absent means both are
   * daemon-local, which is a match — the single-daemon case must not read as cross-relay.
   */
  readonly relayUrl?: string;
  /** Everyone this client can put a current name to, by `userId`. */
  readonly directory: ReadonlyMap<string, KnownUser>;
}

/** Whether two relay identifiers name the same namespace. */
function sameRelay(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  // Trailing slashes are not a different relay. `deriveServerId` keys on the URL as stored, so two
  // spellings of one relay do exist in the wild, and treating them as different namespaces would
  // render every mention from the other spelling as `foreign`.
  return a.replace(/\/+$/, "") === b.replace(/\/+$/, "");
}

/**
 * Resolve one mention against what this client knows.
 *
 * The **snapshot name is the floor, never the preference**: a resolvable user renders under their
 * current display name so a rename reaches old messages, and everyone else renders under the name
 * recorded when they were mentioned. That is why both are carried — neither alone survives both a
 * rename and a foreign relay.
 */
export function resolveMention(mention: MentionRef, context: MentionContext): MentionResolution {
  if (!sameRelay(mention.relayUrl, context.relayUrl)) {
    return {
      state: "foreign",
      userId: mention.userId,
      display: mention.name,
      // Non-null by construction: `sameRelay` only returns false when at least one side is set, and
      // a set `context.relayUrl` against an unset mention still means the mention is from elsewhere
      // (a daemon-local id seen through a relay).
      relayUrl: mention.relayUrl ?? context.relayUrl ?? "",
    };
  }
  const known = context.directory.get(mention.userId);
  if (known === undefined) {
    return { state: "departed", userId: mention.userId, display: mention.name };
  }
  return { state: "linked", userId: mention.userId, display: known.name };
}

/** One run of a message: either plain text or a mention to render as a link. */
export type MentionSegment =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "mention"; readonly text: string; readonly resolution: MentionResolution };

/**
 * Split a message into runs, substituting each mention's live name over its span.
 *
 * **Indexed in Unicode scalar values, not `String.prototype.slice`.** The protocol defines the
 * offsets that way (three languages, one unit they all express first-class), and `slice` counts
 * UTF-16 code units — so a single emoji earlier in the message would shift every following span by
 * one and paint a name over the wrong characters. `Array.from` is the conversion, done once.
 *
 * Spans that overlap or run past the end are skipped rather than clamped. The daemon has already
 * dropped those (`mentions.rs`), so anything arriving here is either from a future version or is
 * corrupt, and rendering a *guess* over somebody's words is worse than rendering their words.
 */
export function segmentMessage(
  text: string,
  mentions: readonly MentionRef[] | undefined,
  context: MentionContext,
): MentionSegment[] {
  const scalars = Array.from(text);
  if (mentions === undefined || mentions.length === 0) {
    return text === "" ? [] : [{ kind: "text", text }];
  }

  const ordered = [...mentions].sort((a, b) => a.start - b.start);
  const segments: MentionSegment[] = [];
  let cursor = 0;
  for (const mention of ordered) {
    const end = mention.start + mention.len;
    if (mention.start < cursor || end > scalars.length) continue;
    if (mention.start > cursor) {
      segments.push({ kind: "text", text: scalars.slice(cursor, mention.start).join("") });
    }
    const resolution = resolveMention(mention, context);
    // The `@` is re-emitted rather than taken from the span, so a live name of a *different length*
    // than the snapshot still renders as one `@name` token. Reusing the span's own text would show
    // the stale name, which is the whole thing this substitution exists to avoid.
    segments.push({ kind: "mention", text: `@${resolution.display}`, resolution });
    cursor = end;
  }
  if (cursor < scalars.length) {
    segments.push({ kind: "text", text: scalars.slice(cursor).join("") });
  }
  return segments;
}

/**
 * How many mentions of `userId` this session owes an answer to.
 *
 * A function rather than a raw map read so the "absent means zero" convention has one home: the
 * daemon omits anybody at zero and omits the session entirely when nothing is outstanding, so three
 * separate absences all have to mean the same thing.
 */
export function pendingFor(
  pending: Readonly<Record<string, number>> | undefined,
  userId: string | undefined,
): number {
  if (pending === undefined || userId === undefined) return 0;
  return pending[userId] ?? 0;
}

/** The cap a badge counts to before it stops counting. Beyond this the exact number is not news. */
export const BADGE_MAX = 9;

/** `"1"`, `"9"`, `"9+"` — or `undefined` when there is no badge to draw. */
export function badgeLabel(count: number): string | undefined {
  if (count <= 0) return undefined;
  return count > BADGE_MAX ? `${BADGE_MAX}+` : String(count);
}
