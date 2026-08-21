import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PendingAttachment } from "@assistant-ui/react";
import type { PathStyle } from "@cadre/protocol";
import {
  createStagingAttachmentAdapter,
  placeable,
} from "../transcript/attachmentAdapter.js";

/**
 * Attachments on a chat that does not exist yet.
 *
 * The live composer gets this for free: `SessionPanel` hands `createStagingAttachmentAdapter` to
 * assistant-ui, whose composer calls `add` on paste/drop/paperclip and awaits `send` before it
 * dispatches the message. A draft has no runtime and no thread -- its text is store state written per
 * keystroke (D6) -- so the same adapter is driven by hand here. `add` and `send` are plain async
 * functions, which is what makes that possible without mounting a runtime to render nothing.
 *
 * ## Why the bytes go up at Send and not at the paperclip
 *
 * Two reasons, and both are about the fact that a draft is *durable*:
 *
 * - Staging on attach writes into somebody's checkout for a chat that may never be sent, and nothing
 *   would ever clean it up -- the draft can sit for days and be discarded.
 * - The working directory can still change afterwards. Picking a different folder, or a different
 *   worktree to run in, moves where the session will actually start; bytes already written under the
 *   old one would be named by a path the agent cannot read.
 *
 * So the `File` is held here and the write happens inside the same `await` that spawns.
 *
 * ## What is deliberately not persisted
 *
 * A `File` is a handle to bytes the page does not own and cannot serialize, so attachments do **not**
 * survive the tab being torn down the way the draft's text and selections do. There is nothing
 * user-visible to say about that after the fact: once the pane is gone there is no record that
 * anything was attached, so a note on the way back would have nothing to point at.
 *
 * The **cross-machine move** is the one teardown that is not a loss, because it is one this pane
 * knows about in advance: `handOff` parks the files for the pane that is opening. See {@link inTransit}.
 */

/** A file chosen but not yet written. `id` and `name` are the adapter's own. */
export interface DraftAttachment {
  id: string;
  name: string;
  /** `"image"` or `"file"`, from the MIME type. Decides which glyph the chip wears. */
  type: PendingAttachment["type"];
}

/** Why the paperclip is dead, or `undefined` when it is live. */
export type AttachBlocker = "folder" | "newWorktree" | "unplaceable";

export interface DraftAttachDeps {
  machineId: string;
  /**
   * Where the session will start, or `undefined` when that is not knowable yet.
   *
   * `undefined` for a folder nobody has chosen, and for `runIn: "worktree.new"` -- a worktree that
   * does not exist until the spawn cuts it, so there is no directory to write into and no path the
   * message could name. An *existing* worktree is fine: `WorktreeInfo` carries its own `path`.
   */
  cwd: string | undefined;
  /** Why `cwd` is absent, so the button can say so rather than just being grey. */
  blocker: AttachBlocker | undefined;
  pathStyle: PathStyle | undefined;
  makeDir: (machineId: string, path: string) => Promise<void>;
  writeFile: (
    machineId: string,
    path: string,
    bytes: Uint8Array,
    opts?: { overwrite?: boolean },
  ) => Promise<void>;
}

export interface DraftAttachments {
  attachments: readonly DraftAttachment[];
  /** `undefined` while the paperclip is live. */
  blocker: AttachBlocker | undefined;
  /** The adapter's own complaint - too big, or a write the machine refused. */
  problem: string | undefined;
  add: (files: readonly File[]) => Promise<void>;
  remove: (id: string) => void;
  /**
   * Write every held file and answer with the paths, in the machine's own spelling.
   *
   * Rejects if any write fails, which is what keeps the spawn from happening: a message naming a
   * file that is not there is the one outcome worth failing the send for. See `attachmentAdapter`.
   */
  stage: () => Promise<string[]>;
  /**
   * Hand what is held to the pane that is about to open for `target`, because this one is closing.
   *
   * Only for the cross-machine move: the draft's text and selections travel through the store, and a
   * `File` cannot, so without this the files would vanish at the moment the old pane unmounted --
   * silently, since the chips go with it. See {@link inTransit}.
   */
  handOff: (target: string) => void;
}

/**
 * Files between two panes, for the one instant a cross-machine move takes.
 *
 * Module scope rather than the store, for the reason the header gives: a `File` is a handle the page
 * cannot serialize, so it can be neither persisted nor put anywhere zustand would keep it. Keyed by
 * the machine being moved *to* and drained by the first pane that mounts for it, which is also what
 * makes it safe against the open and the close racing: whichever order they land in, the new pane
 * finds its files.
 *
 * A leftover entry is possible in exactly one case -- the target pane never opens at all -- and it is
 * bounded rather than a leak: the next move to that machine replaces it, and nothing reads it.
 */
const inTransit = new Map<string, readonly PendingAttachment[]>();

export function useDraftAttachments(deps: DraftAttachDeps): DraftAttachments {
  const [pending, setPending] = useState<readonly PendingAttachment[]>(() => {
    const arriving = inTransit.get(deps.machineId);
    inTransit.delete(deps.machineId);
    return arriving ?? [];
  });
  const [problem, setProblem] = useState<string | undefined>();
  const { machineId, cwd, pathStyle, makeDir, writeFile } = deps;
  /*
    Held in a ref as well as in state, because `stage` is called from the same tick as the click that
    triggered it and must read the list that is on screen rather than the one this render closed over.
  */
  const held = useRef<readonly PendingAttachment[]>([]);
  held.current = pending;

  /**
   * One adapter per working directory, and rebuilt when it moves.
   *
   * The adapter caches the staging directory it derived from `cwd` and the `mkdir` it already did, so
   * reusing one across a folder change would write the new session's files into the old folder. It
   * also mints the collision token once, which is why this is a `useMemo` and not a call per file.
   */
  const adapter = useMemo(
    () =>
      cwd === undefined || !placeable(cwd)
        ? undefined
        : createStagingAttachmentAdapter({
            machineId,
            cwd,
            pathStyle,
            // Wrapped rather than handed over by reference, for the reason `SessionPanel` gives:
            // these are methods on the controller object, and a bare reference would be a hostage to
            // the day one of them starts reading `this`.
            makeDir: (id, path) => makeDir(id, path),
            writeFile: (id, path, bytes, opts) => writeFile(id, path, bytes, opts),
            onProblem: setProblem,
          }),
    [machineId, cwd, pathStyle, makeDir, writeFile],
  );

  /*
    A complaint belongs to the folder it came from. "That file is too big" survives a folder change
    honestly enough, but "the machine refused the write" does not - it is about a directory nobody is
    pointing at any more, and leaving it up reads as the new folder having the same fault.
  */
  useEffect(() => setProblem(undefined), [adapter]);

  const add = useCallback(
    async (files: readonly File[]) => {
      if (adapter === undefined) return;
      for (const file of files) {
        try {
          const accepted = await settle(await adapter.add({ file }));
          if (accepted !== undefined) setPending((current) => [...current, accepted]);
        } catch {
          // Reported through `onProblem` on the way past; the throw is the adapter's contract with
          // the library's own callers and carries nothing this one needs.
        }
      }
    },
    [adapter],
  );

  const remove = useCallback((id: string) => {
    setPending((current) => current.filter((attachment) => attachment.id !== id));
  }, []);

  const handOff = useCallback((target: string) => {
    if (held.current.length > 0) inTransit.set(target, held.current);
  }, []);

  const stage = useCallback(async () => {
    if (held.current.length === 0) return [];
    /*
      Loud rather than empty, and this is the backstop rather than the guard. `DraftPanel` refuses to
      send at all while files are held and there is nowhere to put them (see `attachBlocker` in its
      reason chain), so reaching here means that gate was bypassed. Answering `[]` instead would send
      the message with the attachments quietly dropped and their chips still on screen, which is the
      one failure here that nobody would notice.
    */
    if (adapter === undefined) {
      throw new Error("Attached files have nowhere to go: choose a folder that exists to send them.");
    }
    const paths: string[] = [];
    for (const attachment of held.current) {
      const complete = await adapter.send(attachment);
      for (const part of complete.content) {
        // A text part is what the adapter uses to carry the path; anything else is not one.
        if (part.type === "text") paths.push(part.text);
      }
    }
    return paths;
  }, [adapter]);

  return {
    attachments: pending.map((attachment) => ({
      id: attachment.id,
      name: attachment.name,
      type: attachment.type,
    })),
    blocker: deps.blocker ?? (adapter === undefined ? "unplaceable" : undefined),
    problem,
    add,
    remove,
    stage,
    handOff,
  };
}

/**
 * The one attachment an `add` produced, whichever way the adapter chose to report it.
 *
 * `AttachmentAdapter.add` may return either the finished attachment or an async generator that
 * yields it again as an upload progresses, and its type is the union of the two. The staging adapter
 * used here returns the plain object, but narrowing on the value rather than on our own knowledge of
 * what it returns keeps this honest if it ever grows progress reporting.
 */
async function settle(
  result: PendingAttachment | AsyncGenerator<PendingAttachment, void>,
): Promise<PendingAttachment | undefined> {
  if (!isAsyncGenerator(result)) return result;
  // The last yield is the current state and the earlier ones are progress. A generator that yields
  // nothing produced no attachment at all, so there is nothing to hold on to.
  let last: PendingAttachment | undefined;
  for await (const value of result) last = value;
  return last;
}

function isAsyncGenerator(
  value: PendingAttachment | AsyncGenerator<PendingAttachment, void>,
): value is AsyncGenerator<PendingAttachment, void> {
  return typeof (value as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === "function";
}

/**
 * The message a spawn carries, once the staged files are named in it.
 *
 * One path per line after the typed text, which is the shape the live composer produces too - the
 * transcript folds each attachment's text part in as its own part of the same message. Nothing is
 * written back into the stored draft: these paths exist only for this send, and a failed spawn must
 * leave the field holding what the person actually typed.
 */
export function withAttachmentPaths(text: string, paths: readonly string[]): string {
  if (paths.length === 0) return text;
  return [text, ...paths].filter((line) => line !== "").join("\n");
}
