/**
 * The letters that stand in for a person or a workspace when there is no picture.
 *
 * Shared rather than copied because two surfaces already needed it and drifted: `WorkspaceRail`
 * drew workspace bubbles from its own private copy, and `Avatar` needs the same rule for people.
 * The behaviour they disagree on is only *how many* letters, so that is the parameter and everything
 * else - the word split, the empty-name fallback, the upper-casing - is settled once here.
 *
 * # Why the fallback is a slice and not a placeholder
 *
 * A name with no word boundaries this can find (a cuid, a handle, a script this does not tokenise)
 * still has to produce something a reader can tell apart from the bubble beside it. Slicing the raw
 * string is what makes a rail of pinned cuids readable-ish rather than a column of identical `?`.
 * See `PinnedWorkspace.name` for the case that proved it.
 */
export function initials(name: string, count = 2): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const letters = words
    .slice(0, count)
    // `[...word]` rather than `word[0]`: an astral first character (an emoji, or a name written in
    // a plane above the BMP) is two UTF-16 units, and taking one of them yields a lone surrogate -
    // a replacement glyph where a letter was meant to be.
    .map((word) => [...word][0] ?? "")
    .join("");
  return (letters || [...name.trim()].slice(0, count).join("")).toUpperCase();
}
