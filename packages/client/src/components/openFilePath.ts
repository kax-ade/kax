/**
 * Opening a file named in a chat - the workbench half, imported lazily.
 *
 * Lazily for the two reasons `openSubagent.ts` gives and one of its own. A jsdom test of a
 * transcript component must not load the workbench; a static import from `parts.tsx` or
 * `Markdown.tsx` would close a cycle through the pane modules, which render transcripts; and this
 * one is reached from *every* rendered path segment, so a static import would put the whole editor
 * graph behind the first message that mentions a file.
 */

import { imageMimeType } from "./markdown/images.js";
import { containingFolder } from "./transcript/pathScope.js";
import { baseName } from "./transcript/turnImages.js";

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
  /*
    **An image opens as a picture (#1378)**, in the same right-panel tab the chat's own image tiles
    use, rather than in a text editor that can only say the file is binary. The bytes come through
    the same daemon read as every chat image (`chatImages/source.ts`), under the viewer's role, so
    nothing is opened here that a tile could not already draw.
  */
  const mime = imageMimeType(absolute);
  if (mime !== undefined) {
    const [{ workbenchReady }, { registerImagePane }] = await Promise.all([
      import("../workbench/services.js"),
      import("../workbench/imagePane.js"),
    ]);
    // Awaited first: before the workbench is up `registerImagePane` hands back a pane whose `open`
    // does nothing, and a click that silently does nothing is the defect #1378 reports.
    await workbenchReady();
    const pane = await registerImagePane();
    await pane.open({
      key: `link:${machineId}:${absolute}`,
      name: baseName(absolute),
      source: { kind: "file", machineId, path: absolute, mime },
    });
    return;
  }
  const { registerWorkspaceRoot, openFileEditor } = await import("../workbench/services.js");
  const folder = containingFolder(absolute);
  const registered = await registerWorkspaceRoot(machineId, folder);
  if (!registered) throw new Error(`Could not read ${folder} on this machine.`);
  await openFileEditor(machineId, absolute, position);
}

/**
 * Does this file exist on that machine?
 *
 * Three answers, and the middle one is the reason this is not a `boolean`.
 *
 * - **`true`** — a stat ran and found a plain file.
 * - **`false`** — a stat ran and the file was **not there**. Only `ENOENT` and `ENOTDIR` say this.
 * - **`undefined`** — **unknown**, and it is not "missing": there is no filesystem seam before the
 *   workbench starts; the machine is unreachable; the caller is not allowed to look; the path is a
 *   directory; the stat ran and said something this function cannot read.
 *
 * Collapsing the last group into `false` was the bug this signature was widened to fix. A **denial**
 * in particular means the daemon never touched the filesystem — `cadre-fs` answers identically for
 * a path outside the caller's roots whether or not it exists — so "denied" reported as "missing"
 * tells the reader that a file they can see named in the conversation is gone. And the consequence
 * is not only a wrong word in a tooltip: an unknown answer leaves a link alone, while a `false`
 * takes the underline away, so a sharee would have had confirmed files silently unlinked.
 *
 * A directory is `undefined` rather than `false` for the same reason, as `DiffSummary` records:
 * it is not the thing a link claims to open, and it is not evidence that the link is wrong.
 */
export async function fileExists(machineId: string, absolute: string): Promise<boolean | undefined> {
  const { workbenchFileSystem } = await import("../workbench/services.js");
  const fs = workbenchFileSystem(machineId);
  if (fs === undefined) return undefined;
  try {
    const stat = await fs.stat(absolute);
    /*
      **A directory is `undefined`, not `false`.** It is not the thing a link claims to open, and it
      is not evidence that the link is wrong either — `DiffSummary` records the same distinction for
      the same reason. Reading it as missing would take the underline off `archive.ts/` and leave the
      reader unable to tell a directory from a file that is not there. A false negative here is the
      safe direction anyway: the path stays prose, which is where it was before this ran.
    */
    return stat.isDir ? undefined : true;
  } catch (error) {
    return isMissing(error) ? false : undefined;
  }
}

/**
 * Did this failure come from the file not being there?
 *
 * `.code` is what the daemon client sets (`FsRequestError`); a seam that only writes the errno into
 * the message — the scenarios' memory filesystem throws `ENOENT: <path>` — still says which, and
 * that is the same fallback `chatImages/source.ts` reads for the same reason. A `denied` error is
 * never missing, whatever its code: the daemon reported a refusal, so it learned nothing.
 */
function isMissing(error: unknown): boolean {
  const denial = (error as { denied?: unknown } | undefined)?.denied;
  if (typeof denial === "string") return false;
  const message = error instanceof Error ? error.message : "";
  const code = (error as { code?: unknown } | undefined)?.code ?? /^(E[A-Z]+):/.exec(message)?.[1];
  return code === "ENOENT" || code === "ENOTDIR";
}
