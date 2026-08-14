/**
 * How the client decides which path rules apply to a path - and, in one narrow remaining case,
 * which OS it is itself running on.
 *
 * It lives in its own module purely so the **boot path** can ask those questions without paying for
 * the answers' neighbours: it used to sit in `fsProvider.ts`, which statically imports VS Code's
 * `uri`, `event` and `files` modules, so `main.tsx` reading one four-line predicate dragged those
 * into the entry chunk. `fsProvider` re-exports `detectWindows`, so every existing importer is
 * unaffected.
 */

import type { MachineInfo, PathStyle } from "@cadre/protocol";

/**
 * Which path semantics **this browser's** machine uses.
 *
 * Deliberately almost unused now. It answered "how do I read this path?" for years, and that was
 * the wrong question: the paths the workbench converts are session `cwd`s reported by a daemon,
 * which since Phase 5 may be on another OS entirely - so a Linux client could not open any file on
 * a Windows machine (#33). The machine's own answer (`MachineInfo.pathStyle`) replaced it
 * everywhere a path is involved.
 *
 * What is left is the one question that really is about this browser: the page-wide
 * `PathCaseSensitive` capability VS Code asks per *scheme*, which cannot be answered per machine.
 */
export function detectWindows(): boolean {
  if (typeof navigator === "undefined") return false;
  const platform = navigator.platform || "";
  if (platform) return /^win/i.test(platform);
  return /windows/i.test(navigator.userAgent || "");
}

/**
 * How a machine spells its paths, or `undefined` when it has not said.
 *
 * A function rather than a map so callers stay indifferent to where the roster lives - the app
 * reads the store, the scenario page reads its fixture store, and `services.ts` is handed one
 * without importing either.
 */
export type MachinePathStyles = (machineId: string) => PathStyle | undefined;

/**
 * A lookup over the roster the store holds.
 *
 * **Keyed case-insensitively**, because the ids it is asked about have often been through a
 * `cadre://` authority, and `URI.toString()` lower-cases those (see `fsProvider.toAuthority`). A
 * roster keyed by the advertised spelling would then miss on every machine whose id has an
 * upper-case letter, and a miss reads as "this machine never said" - the answer that puts the
 * client back to guessing.
 */
export function pathStylesOf(
  machines: Iterable<[string, Pick<MachineInfo, "pathStyle">]> | undefined,
): MachinePathStyles {
  const byId = new Map<string, PathStyle | undefined>();
  for (const [machineId, machine] of machines ?? []) byId.set(machineId.toLowerCase(), machine.pathStyle);
  return (machineId) => byId.get(machineId.toLowerCase());
}
