/**
 * Opening a file named in a chat - the workbench half, imported lazily.
 *
 * Lazily for the two reasons `openSubagent.ts` gives and one of its own. A jsdom test of a
 * transcript component must not load the workbench; a static import from `parts.tsx` or
 * `Markdown.tsx` would close a cycle through the pane modules, which render transcripts; and this
 * one is reached from *every* rendered path segment, so a static import would put the whole editor
 * graph behind the first message that mentions a file.
 */

import { containingFolder } from "./transcript/pathScope.js";

/** Where in the file to land, from a `:42` or `:42:7` suffix. */
export interface FilePosition {
  readonly line: number;
  readonly column?: number;
}

/**
 * Register the folder, **then** open the file. Never the other way round.
 *
 * The same order `openPickedFile` documents, for the same reason: `CadreFileSystemProvider` answers
 * `NoPermissions` for anything outside a root the client has registered, so opening first reaches
 * the user as a refusal of a file the daemon was never asked about. The registration is not a
 * grant - the daemon's own authorizer decides, and is unmoved by anything this client says.
 *
 * A registration that registered nothing (`undefined`: an unknown machine, a path that normalizes
 * away) stops the open rather than being pressed on through.
 */
export async function openFilePath(
  machineId: string,
  absolute: string,
  position?: FilePosition,
): Promise<void> {
  const { registerWorkspaceRoot, openFileEditor } = await import("../workbench/services.js");
  const folder = containingFolder(absolute);
  const registered = await registerWorkspaceRoot(machineId, folder);
  if (!registered) throw new Error(`Could not read ${folder} on this machine.`);
  await openFileEditor(machineId, absolute, position);
}

/**
 * Does this file exist on that machine?
 *
 * `undefined` is **unknown, and is not "missing"** - the distinction `DiffSummary` makes for the
 * same reason. There is no filesystem seam before the workbench starts, and a directory is not the
 * thing a link claims to open but is not evidence that the link is wrong either. Only a stat that
 * ran and failed is worth marking, because only that one tells the reader something.
 */
export async function fileExists(machineId: string, absolute: string): Promise<boolean | undefined> {
  const { workbenchFileSystem } = await import("../workbench/services.js");
  const fs = workbenchFileSystem(machineId);
  if (fs === undefined) return undefined;
  try {
    return !(await fs.stat(absolute)).isDir;
  } catch {
    return false;
  }
}
