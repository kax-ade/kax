export type ConstraintSite = { file: string; kind: string; schemaName: string; line: number };

/**
 * Matched as patterns rather than substrings so that `\.refine (x)` and a call whose
 * paren has wrapped to the next line are still found. The label is the canonical
 * spelling, which is what {@link ConstraintSite.kind} reports.
 */
const KINDS: { label: string; pattern: RegExp }[] = [
  { label: ".refine", pattern: /\.refine\s*\(?\s*$|\.refine\s*\(/ },
  { label: ".superRefine", pattern: /\.superRefine\s*\(?\s*$|\.superRefine\s*\(/ },
  { label: "z.preprocess", pattern: /\bz\s*\.\s*preprocess\s*\(?\s*$|\bz\s*\.\s*preprocess\s*\(/ },
];

/**
 * Find every cross-field constraint in the zod sources, attributing each to the
 * nearest preceding `export const <Name> =`. Deliberately textual: a type-aware
 * pass would be heavier and this only has to be conservative in one direction —
 * it must never MISS a site, and a spurious extra site is a cheap false alarm.
 */
export const findConstraintSites = (
  sources: { file: string; text: string }[],
): ConstraintSite[] => {
  const sites: ConstraintSite[] = [];
  for (const { file, text } of sources) {
    const lines = text.split(/\r?\n/);
    let current = "<unknown>";
    lines.forEach((line, index) => {
      // No `[:=]` requirement: `export const Name` with the `=` on the next line is
      // valid TypeScript, and demanding one here would attribute its constraints to
      // whichever export happened to be declared above it.
      const declaration = /^export const (\w+)\b/.exec(line);
      if (declaration) current = declaration[1]!;
      for (const { label, pattern } of KINDS) {
        if (pattern.test(line)) {
          sites.push({ file, kind: label, schemaName: current, line: index + 1 });
        }
      }
    });
  }
  return sites;
};
