export type ConstraintSite = { file: string; kind: string; schemaName: string; line: number };

const KINDS = [".refine(", ".superRefine(", "z.preprocess("];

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
      const declaration = /^export const (\w+)\s*[:=]/.exec(line);
      if (declaration) current = declaration[1]!;
      for (const kind of KINDS) {
        if (line.includes(kind)) {
          sites.push({ file, kind: kind.replace("(", ""), schemaName: current, line: index + 1 });
        }
      }
    });
  }
  return sites;
};
