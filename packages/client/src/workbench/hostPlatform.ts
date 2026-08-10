/**
 * Which path semantics this machine uses - and nothing else.
 *
 * It lives in its own module purely so the **boot path** can ask the question without paying for
 * the answer's neighbours: it used to sit in `fsProvider.ts`, which statically imports VS Code's
 * `uri`, `event` and `files` modules, so `main.tsx` reading one four-line predicate dragged those
 * into the entry chunk. `fsProvider` re-exports it, so every existing importer is unaffected.
 */
export function detectWindows(): boolean {
  if (typeof navigator === "undefined") return false;
  const platform = navigator.platform || "";
  if (platform) return /^win/i.test(platform);
  return /windows/i.test(navigator.userAgent || "");
}
