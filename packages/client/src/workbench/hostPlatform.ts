/**
 * Which path semantics this machine uses - and nothing else.
 *
 * It lives in its own module purely so the **boot path** can ask the question without paying for
 * the answer's neighbours: it used to sit in `fsProvider.ts`, which statically imports VS Code's
 * `uri`, `event` and `files` modules, so `main.tsx` reading one four-line predicate dragged those
 * into the entry chunk. `fsProvider` re-exports it, so every existing importer is unaffected.
 */

let forcedWindows: boolean | undefined;

/**
 * Pin the answer, overriding host detection. **Scenario harness only.**
 *
 * The scenario fixtures speak Windows paths (`C:/work/cadre` everywhere), so on a
 * non-Windows dev host the honest host answer makes `toUriPath` reject every
 * fixture path - a workbench scenario then dies at boot on macOS/Linux and the
 * same page renders fine on Windows, which turns the e2e suite and the screenshot
 * harness into a function of the developer's laptop. The scenario entry pins the
 * semantics to the fixture's instead; the app never calls this.
 */
export function forceWindowsPathSemantics(windows: boolean | undefined): void {
  forcedWindows = windows;
}

export function detectWindows(): boolean {
  if (forcedWindows !== undefined) return forcedWindows;
  if (typeof navigator === "undefined") return false;
  const platform = navigator.platform || "";
  if (platform) return /^win/i.test(platform);
  return /windows/i.test(navigator.userAgent || "");
}
