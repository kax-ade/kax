import { compareVersions, entriesBetween, entryFor, isVersion, type ChangelogEntry } from "../../scripts/changelog.mjs";

export type WhatsNewDecision =
  | { kind: "none" }
  /** Remember `current` without showing anything. */
  | { kind: "record" }
  | { kind: "show"; entries: ChangelogEntry[] };

/**
 * What the first launch of `current` should do, given the version whose notes were last shown
 * (`SessionState.lastSeenVersion`: `undefined` fresh install, `null` existing user from before it).
 */
export function decideWhatsNew(lastSeen: string | null | undefined, current: string, entries: ChangelogEntry[]): WhatsNewDecision {
  if (!isVersion(current)) return { kind: "none" };
  if (lastSeen === undefined) return { kind: "record" };
  if (lastSeen !== null && compareVersions(current, lastSeen) <= 0) return { kind: "none" };
  const shown = lastSeen === null
    ? [entryFor(entries, current)].filter((x): x is ChangelogEntry => x !== undefined)
    : entriesBetween(entries, lastSeen, current);
  // A build with no entry of its own (a source build between releases) would open on older notes
  // under a title naming this version. Do nothing, and do not record: the unseen range stays unseen
  // so a later build that does have notes still shows it.
  if (!entryFor(shown, current)) return { kind: "none" };
  return { kind: "show", entries: shown };
}
