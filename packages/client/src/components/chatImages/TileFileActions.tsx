/**
 * The file toolbar on a video tile (#1386): "show the artifact in its folder" and
 * "open it with the default program", beside the picture the agent made.
 *
 * Only for a tile whose bytes came from a **file on the conversation's machine** — an inline image
 * has no path to reveal, and a file on some other machine than the transcript's is not one this
 * host can speak for. Pinned to the tile's top-left corner and drawn on hover or focus, opposite the
 * tile's own buttons on the right.
 */

import { useState } from "react";
import { cn } from "../../lib/utils.js";
import { FileActionsToolbar } from "../transcript/fileActions.js";
import { useFileLinkHost } from "../transcript/fileLinks.js";
import { Tooltip } from "../ui/tooltip.js";
import type { ImageSource } from "./source.js";

export function TileFileActions({ source }: { source: ImageSource }) {
  const host = useFileLinkHost();
  const [failure, setFailure] = useState<string | undefined>();
  if (source.kind !== "file" || host === undefined) return null;
  if (host.machineId.toLowerCase() !== source.machineId.toLowerCase()) return null;
  return (
    <span
      className={cn(
        "absolute left-1 top-1 z-10 hidden group-hover:block group-focus-within:block",
        failure !== undefined && "block",
      )}
    >
      <FileActionsToolbar
        path={source.path}
        native={host.native}
        onFailure={setFailure}
        className="flex"
      />
      {failure !== undefined ? (
        <Tooltip label={failure} anchorClassName="mt-1 block max-w-48">
          <span role="status" className="block max-w-48 rounded bg-background/95 px-1.5 py-0.5 text-2xs text-destructive shadow">
            {failure}
          </span>
        </Tooltip>
      ) : null}
    </span>
  );
}
