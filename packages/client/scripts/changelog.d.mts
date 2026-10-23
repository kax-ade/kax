export interface ChangelogEntry {
  version: string;
  /** `YYYY-MM-DD`, the publish date. */
  date: string;
  /** The entry's body below its heading, trimmed. */
  markdown: string;
}
export function parseChangelog(text: string): ChangelogEntry[];
export function compareVersions(a: string, b: string): number;
export function isVersion(value: unknown): value is string;
export function entryFor(entries: ChangelogEntry[], version: string): ChangelogEntry | undefined;
export function entriesBetween(entries: ChangelogEntry[], after: string | null, upTo: string): ChangelogEntry[];
export function lintChangelog(text: string): string[];
export function renderMarkdownSubset(markdown: string): string;
