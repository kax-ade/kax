/**
 * One person, drawn as small as a roster needs them: their picture if they have one, their initial
 * on a colour of their own if they do not.
 *
 * # The colour is not a theme token, deliberately
 *
 * Themes here are user-installable (`theme/load.ts`), and `theme/schema.ts` accepts any non-empty
 * string for a colour - so a palette derived from `--accent` or `--muted` is a palette whose
 * legibility a stranger's theme decides. The letter would then be unreadable through configuration
 * rather than through a code change, which is the same defect `theme/contrast.ts` was written to
 * stop for the focus ring. So {@link AVATAR_PALETTE} is self-contained, its foreground is paired
 * with its background rather than inherited, and `Avatar.test.tsx` measures every pair against
 * `MIN_BODY_TEXT_CONTRAST`.
 *
 * They are all mid-dark and saturated with a white letter for one further reason: an avatar sits on
 * the app's own surface, and a palette that mixed pale and dark fills would have half its entries
 * glowing on a dark theme and the other half vanishing on a light one. The hue carries the identity;
 * the lightness stays put.
 *
 * # The hash is over `userId`, not the name
 *
 * A person's colour must survive a rename - the roster is the only thing that would change, and
 * somebody changing their display name should not become a different-coloured stranger to everyone
 * watching. Hashing the id also makes the choice agree across clients with no coordination at all:
 * the relay never sends a colour, and it never needs to.
 */

import { useEffect, useState } from "react";
import { useSessionState } from "../react/context.js";
import { selectActiveServer } from "../store/context.js";
import { fetchAvatarBlobUrl } from "../relay/avatar.js";
import { initials } from "../lib/initials.js";
import { cn } from "../lib/utils.js";

/**
 * The fills a person can be assigned, each with the foreground that is legible on it.
 *
 * Ten hues, which is enough that a roster of three or four rarely collides and few enough that each
 * is distinguishable from its neighbours at 20px. Order is fixed and load-bearing: it is the index
 * space {@link avatarColorIndex} hashes into, so **inserting an entry recolours everybody**. Append
 * rather than insert.
 */
export const AVATAR_PALETTE: ReadonlyArray<{ bg: string; fg: string }> = [
  { bg: "#1e40af", fg: "#ffffff" },
  { bg: "#9a3412", fg: "#ffffff" },
  { bg: "#166534", fg: "#ffffff" },
  { bg: "#5b21b6", fg: "#ffffff" },
  { bg: "#9f1239", fg: "#ffffff" },
  { bg: "#115e59", fg: "#ffffff" },
  { bg: "#86198f", fg: "#ffffff" },
  { bg: "#3f6212", fg: "#ffffff" },
  { bg: "#7c2d12", fg: "#ffffff" },
  { bg: "#1e3a8a", fg: "#ffffff" },
];

/**
 * Which palette entry an id gets: FNV-1a, folded into the palette's length.
 *
 * FNV rather than a sum of char codes, because ids in this system are near-identical by
 * construction - every relay cuid begins `cm` and differs late - and a sum distributes those badly
 * enough that a whole roster can land on one colour. Exported for the test that asserts the choice
 * is stable, which is the property the feature actually depends on.
 */
export function avatarColorIndex(userId: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < userId.length; i += 1) {
    hash ^= userId.charCodeAt(i);
    // `Math.imul` keeps this a 32-bit multiply; `hash * 16777619` would silently leave the range
    // where doubles are exact and start losing the low bits that carry the entropy.
    hash = Math.imul(hash, 0x01000193);
  }
  return Math.abs(hash) % AVATAR_PALETTE.length;
}

/**
 * The blob URL for one person's current picture, or `undefined` while there is none to show.
 *
 * Undefined covers three states the caller renders identically - no picture, not fetched yet, and
 * the fetch failed - because all three mean "draw their initial", and a component that told them
 * apart could only use the difference to draw something worse.
 */
function useAvatarUrl(userId: string, version: string | undefined, fetchImpl?: typeof fetch): string | undefined {
  const server = useSessionState((s) => selectActiveServer(s));
  const token = useSessionState((s) => s.contexts.get(s.active.contextId)?.identity?.accessToken);
  const relayUrl = server?.relayUrl;
  const contextId = server?.serverId;
  const key = version === undefined || relayUrl === undefined || token === undefined
    ? undefined
    : JSON.stringify([contextId, relayUrl, userId, version]);
  const [image, setImage] = useState<{ key: string; url: string }>();

  useEffect(() => {
    if (key === undefined || version === undefined || relayUrl === undefined || token === undefined) return;
    let cancelled = false;
    void fetchAvatarBlobUrl(relayUrl, token, userId, version, fetchImpl).then((next) => {
      if (!cancelled) setImage(next === undefined ? undefined : { key, url: next });
    });
    return () => { cancelled = true; };
  }, [key, userId, version, relayUrl, token, fetchImpl]);

  return image?.key === key ? image?.url : undefined;
}

export function Avatar({
  userId,
  name,
  avatar,
  imageUrl,
  size = 20,
  letters = 1,
  className,
  fetchImpl,
}: {
  userId: string;
  /** What to take the initial from, and what the image's `alt` says. */
  name: string;
  /** The version token from presence; absent means this person has no picture. */
  avatar?: string;
  /**
   * A picture the caller already holds, which wins over {@link avatar}.
   *
   * For the one surface that reads a face without a roster behind it: your own account settings,
   * which fetch the current bytes directly because they have no version token to cache under. Kept
   * as a prop rather than a second component so the fill, the crop and the initial fallback stay in
   * one place - a preview that drew its own circle would drift from the roster's within a release.
   */
  imageUrl?: string;
  /** Edge length in pixels. Inline rather than a class, because callers pick from 14 to 36. */
  size?: number;
  /** How many letters the fallback draws. One by default; the rail's own bubbles want two. */
  letters?: number;
  className?: string;
  /** Test seam, matching `relay/*.ts`: the fetch the picture is read with. */
  fetchImpl?: typeof fetch;
}) {
  const fetched = useAvatarUrl(userId, avatar, fetchImpl);
  const url = imageUrl ?? fetched;
  const { bg, fg } = AVATAR_PALETTE[avatarColorIndex(userId)]!;

  return (
    <span
      // `aria-hidden`, and every caller of this component is inside something that names the person
      // in text - a `UserCard` trigger's label, a profile heading. Announcing "AB, image" beside
      // that name is the classic duplicate-label reading, and the picture carries no information the
      // name does not.
      aria-hidden
      className={cn(
        "inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full font-medium leading-none",
        className,
      )}
      style={{
        width: size,
        height: size,
        // The fill stays behind the image as well as instead of it: a transparent PNG then sits on
        // this person's own colour rather than on whatever happens to be underneath.
        backgroundColor: bg,
        color: fg,
        // Scaled rather than stepped through Tailwind's sizes, because the callers are 14/20/36 and
        // a fixed 8px size that reads at 14 is a speck at 36.
        fontSize: Math.max(8, Math.round(size * 0.42)),
      }}
    >
      {url === undefined ? initials(name, letters) : (
        <img src={url} alt="" className="h-full w-full object-cover" />
      )}
    </span>
  );
}
