import { parseChangelog, type ChangelogEntry } from "../../scripts/changelog.mjs";

/**
 * The repository's `CHANGELOG.md`, parsed: what "What's new" and Settings › About show.
 *
 * Bundled rather than fetched, as `THIRD_PARTY_NOTICES` is (`thirdPartyNotices.ts`): it works
 * offline and in the browser build, and it always describes the build that carries it - the release
 * workflow refuses to publish a version whose entry is missing. A dynamic import, so the text is its
 * own chunk, fetched when something asks for it.
 */
export async function loadChangelog(): Promise<ChangelogEntry[]> {
  return parseChangelog((await import("../../../../CHANGELOG.md?raw")).default);
}
