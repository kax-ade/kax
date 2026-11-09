/**
 * What a tab that shows a file says about **where** the file is, for VS Code's tab strip.
 *
 * VS Code tells two tabs with the same name apart by asking each for `getDescription(verbosity)` and
 * drawing it dimmed beside the name (`workbench.editor.labelFormat: default`). A file editor's input
 * answers with its folder; a `SimpleEditorInput` answers with nothing, so two `README.md` previews
 * from different folders drew as two identical tabs (owner, 2026-10-22: keep VS Code's style, but
 * these tabs must say which file is which).
 *
 * The three verbosities are the file editor's: `SHORT` the containing folder's name, `MEDIUM` the
 * folder's path, `LONG` the file's whole path.
 */

/** `Verbosity` from `vs/workbench/common/editor`: the values VS Code passes. */
export const VERBOSITY = { SHORT: 0, MEDIUM: 1, LONG: 2 } as const;

/**
 * A file tab's title: the name, and at `LONG` -- the tab's hover -- the whole path, as a file
 * editor's tab hovers. `SimpleEditorInput` answers the bare name at every verbosity.
 */
export function fileTabTitle(name: string, path: string, verbosity?: number): string {
  return verbosity === VERBOSITY.LONG ? path.replace(/\\/g, "/") : name;
}

export function fileTabDescription(path: string, verbosity?: number): string {
  const normalized = path.replace(/\\/g, "/");
  if (verbosity === VERBOSITY.LONG) return normalized.replace(/\/+$/, "");
  const cut = normalized.lastIndexOf("/");
  let folder = cut <= 0 ? (cut === 0 ? "/" : "") : normalized.slice(0, cut);
  // A file at a drive's root: `C:` alone is drive-relative, `C:/` is the root (Codex review).
  if (/^[A-Za-z]:$/.test(folder)) folder = `${folder}/`;
  if (verbosity === VERBOSITY.MEDIUM) return folder;
  const segments = folder.split("/").filter((segment) => segment !== "");
  return segments.length <= 1 && /^[A-Za-z]:\/?$/.test(folder) ? folder.replace(/\/?$/, "/") : segments.pop() ?? folder;
}
