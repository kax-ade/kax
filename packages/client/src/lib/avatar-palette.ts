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
