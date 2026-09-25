import { useCallback, useEffect, useRef, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { Button } from "./ui/button.js";
import { Input } from "./ui/input.js";
import { useController, useSessionState } from "../react/context.js";
import { useT } from "../i18n/index.js";
import { createPathTree, type PathNode, type PathTreeHandle } from "./pathTree.js";

export interface PathPickerProps {
  machineId: string;
  /**
   * What to call the machine in the title. Optional: when a caller has nothing better than an id,
   * the picker resolves one from the roster itself -- see the note on the title below.
   */
  machineName?: string;
  select: "directory" | "file" | "both";
  initialPath?: string;
  onSelect: (path: string) => void;
  onCancel: () => void;
}

/**
 * Browse a machine's filesystem and choose a path, as a tree.
 *
 * **`PathPicker`, never a native dialog (D8).** It browses *the machine* over the protocol, so it is
 * the only route that answers for a box reached over the relay -- and the webview is deliberately
 * granted no filesystem permission at all.
 *
 * The widget is **VS Code's own `AsyncDataTree`** (see `pathTree.ts` for why that is free here), which
 * replaced a flat one-directory-at-a-time list. Four behaviours differ from that list, deliberately:
 *
 * - **A click selects; the twisty expands.** The flat list navigated *into* a folder on click and
 *   `Select` then took whichever directory you had ended up standing in -- so the folder you clicked
 *   was never the folder you got, and nothing on screen said which one `Select` meant. The footer now
 *   names the selection outright.
 * - **Choosing a directory lists only directories.** Every path this mode can return is a folder, so
 *   a file was a row that existed only to be refused -- and in a folder of a hundred files it buried
 *   the two subdirectories that were the real choices. File mode still shows folders, inert, because
 *   there a folder is the route to the answer rather than a dead end.
 * - **A path can be typed as well as clicked.** A tree is the wrong shape for a path you already
 *   know -- a repo eight levels down is eight expansions and eight round trips, and a path in the
 *   clipboard had nowhere to go at all. The field takes one and reveals it, which is the same walk
 *   `initialPath` does, so a typed path that does not resolve is reported the same way rather than
 *   leaving the tree parked somewhere else in silence.
 * - **A folder that will not list no longer replaces what is on screen.** It is one failed branch
 *   beside its siblings, so the message names that folder rather than having to explain that the
 *   entries under it belong to some other path.
 */
export function PathPicker({ machineId, machineName, select, initialPath, onSelect, onCancel }: PathPickerProps) {
  const t = useT();
  const controller = useController();
  /*
    The title names the machine, never its id.

    It used to interpolate `machineId`, so the dialog read "Browse cmt9n1b3b0009a1aomsxfr570" -- a
    string the reader has never seen anywhere else in the product. Resolved here rather than at each
    caller because two of the four have only an id to hand (`PreviewEmpty`, the scenario), and the
    three tiers are `buildChatListModel.nameFor`'s: the roster row, then the last name this client saw
    the machine under, then the id as the floor. A caller that already holds the name passes it, which
    is right even before the roster has arrived.
  */
  const rosterName = useSessionState((s) => s.machines.get(machineId)?.name ?? s.machineNames[machineId]);
  const title = machineName ?? rosterName ?? machineId;
  /**
   * The tree's host element as **state**, not a ref.
   *
   * `DialogContent` renders through a Radix portal, which has no container on its first commit and
   * therefore renders nothing: a `useRef` is still `null` when this component's effects run, and the
   * effect that builds the tree would never run again because its other dependencies never change.
   * Measured -- the effect fired once, saw `null`, and bailed, leaving an empty box that said
   * "Listing this folder..." forever. A callback ref re-renders when the node attaches, so the
   * element is a dependency like any other.
   */
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const tree = useRef<PathTreeHandle | undefined>(undefined);

  const [chosen, setChosen] = useState<PathNode | undefined>();
  const [loading, setLoading] = useState(true);
  /**
   * The last directory that would not list, *and which one it was*.
   *
   * Named rather than bare: the tree keeps every other branch on screen, so an unattributed message
   * under a working listing reads as "these entries are broken".
   */
  const [failed, setFailed] = useState<{ path: string; message: string } | undefined>();
  /**
   * A directory the daemon would not list in full.
   *
   * Kept because it is the one thing a tree cannot show: entries that were withheld leave a folder
   * looking merely small. The flat list had a "... truncated" line for exactly this and the first
   * cut of this rewrite dropped the flag on the floor.
   */
  const [truncated, setTruncated] = useState<string | undefined>();
  /**
   * The path in the field, which is *both* an input and a readout.
   *
   * It follows the selection while the user is not typing in it, so it always names what `Select`
   * would take and can be edited from there rather than retyped. `editing` is what keeps those two
   * jobs apart: a sync that fired mid-keystroke would rewrite the path under the cursor.
   */
  const [typed, setTyped] = useState(initialPath ?? "");
  const editing = useRef(false);
  /** A reveal started from the field. Only this one needs a spinner-ish state; the boot has its own. */
  const [going, setGoing] = useState(false);

  /*
    `onSelect`/`onCancel` change identity on every render of most callers, and rebuilding the tree
    would throw away the user's expansion state each time. The widget is built once per
    (machine, mode) and reads the current callbacks through a ref.
  */
  const latest = useRef({ onSelect, onCancel });
  latest.current = { onSelect, onCancel };

  useEffect(() => {
    const container = host;
    if (!container) return;
    let disposed = false;
    let handle: PathTreeHandle | undefined;
    // The roots call happens before the tree exists, so it is not covered by the tree's own
    // in-flight set. Closing the picker must still stop it.
    const boot = new AbortController();

    setLoading(true);
    void (async () => {
      try {
        /*
          Asked once, and used twice: the roots are the tree's top level, and the same answer carries
          `home`, which is where a picker with no `initialPath` opens. Fetching them inside the tree's
          data source and again for `home` was two round trips for one answer.
        */
        const answer = await controller.browseRoots(machineId, { signal: boot.signal });
        if (disposed) return;
        const roots = answer.roots.map((root) => ({ path: root.path, name: root.name, isDir: true }));

        /*
          Whether *this* boot has already named a failure.

          Without it, an ancestor that refused with `EACCES` was reported by the listing and then
          immediately overwritten by the walk's own "no such folder" -- turning an actionable
          permissions error into a wrong claim that the folder does not exist. Raised by an
          independent review.
        */
        let reported = false;
        /*
          Every callback is gated on `disposed`.

          The widget outlives a React commit, and its callbacks are ordinary closures: a listing that
          settles after the picker closed, or after the mode changed and a second tree was built,
          would otherwise write this effect's state over the replacement's.
        */
        handle = await createPathTree(container, {
          select,
          separator: answer.separator,
          ariaLabel: t("project.pathPicker.entriesAria"),
          source: {
            roots: async () => roots,
            children: async (path, signal) => {
              const listed = await controller.browseDir(machineId, path, { signal });
              return {
                entries: listed.entries.map((e) => ({ path: e.path, name: e.name, isDir: e.isDir })),
                ...(listed.truncated === undefined ? {} : { truncated: listed.truncated }),
              };
            },
          },
          onSelect: (node) => { if (!disposed) setChosen(node); },
          onConfirm: (node) => { if (!disposed) latest.current.onSelect(node.path); },
          onError: (path, message) => {
            if (disposed) return;
            reported = true;
            setFailed({ path, message });
          },
          onTruncated: (path) => { if (!disposed) setTruncated(path); },
        });
        if (disposed) return handle.dispose();
        tree.current = handle;
        // `home` is where a picker with nothing to go on should open, and it is the roots call that
        // knows it -- so the reveal waits for the tree rather than racing it.
        /*
          A path that does not resolve is reported, not swallowed.

          The flat picker asked the daemon for `initialPath` directly, so a bad one came back as the
          daemon's own `ENOENT` and was shown. A tree walk instead runs out of matching children and
          stops -- which would leave the picker open on the last real ancestor saying nothing about
          why it is not where it was asked to be.
        */
        const open = initialPath ?? answer.home;
        const found = await handle.reveal(open);
        // Seeded here rather than only from `chosen`: a file picker opens on a *directory*, which it
        // cannot select, so nothing would ever have put the opening path in the field.
        if (!disposed && found) setTyped(open);
        // `disposed` is re-read *after* the await. Reading it once before was a race: cleanup during
        // a pending reveal left this branch still writing state for a picker that had gone.
        if (!disposed && !found && !reported) {
          setFailed({ path: open, message: t(select === "file" ? "project.pathPicker.noSuchFile" : "project.pathPicker.noSuchPath") });
        }
        /*
          Focus lands in the tree, not on `Cancel`.

          Radix focuses the first tabbable child of a dialog, which here is the path field -- so arrow
          keys did nothing until the user clicked a row. A picker whose entire job is choosing one of
          these rows should arrive ready to move between them, and it is also what makes the
          selection read as *active* rather than as the dimmer inactive wash. The field is one Tab
          away and is prefilled, so nothing is lost by not landing in it.
        */
        if (!disposed) handle.focus();
      } catch (err) {
        if (!disposed) {
          setFailed({ path: "", message: err instanceof Error ? err.message : String(err) });
        }
      } finally {
        if (!disposed) setLoading(false);
      }
    })();

    return () => {
      disposed = true;
      boot.abort();
      tree.current = undefined;
      handle?.dispose();
    };
    // `initialPath` is where to *open*, not a controlled value; re-revealing on every change would
    // fight the user's own navigation.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `initialPath` opens the tree once, see above
  }, [controller, machineId, select, host, t]);

  // The widget is virtualized, so it needs a real height and has to be told when it changes.
  useEffect(() => {
    if (!host || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => tree.current?.layout());
    observer.observe(host);
    return () => observer.disconnect();
  }, [host]);

  /*
    The field follows the selection, except while it is being typed in.

    Clicking through the tree is the common way to move, and a path bar that went stale the moment
    you did would be a worse lie than no path bar: it would name a folder that is not the one
    `Select` takes.
  */
  useEffect(() => {
    if (!chosen || editing.current) return;
    setTyped(chosen.path);
  }, [chosen]);

  /**
   * Reveal what is in the field.
   *
   * The same walk `initialPath` takes, and it reports failure the same way, because they are the
   * same mistake: a path that is not on this machine. Focus moves into the tree on success -- you
   * asked to go somewhere, and arrow keys should carry on from there without a click.
   */
  const go = useCallback(async () => {
    const target = typed.trim();
    const handle = tree.current;
    if (!target || !handle) return;
    setGoing(true);
    try {
      const found = await handle.reveal(target);
      if (found) {
        setFailed(undefined);
        editing.current = false;
        handle.focus();
      } else {
        setFailed({
          path: target,
          message: t(select === "file" ? "project.pathPicker.noSuchFile" : "project.pathPicker.noSuchPath"),
        });
      }
    } finally {
      setGoing(false);
    }
  }, [typed, select, t]);

  const confirm = useCallback(() => {
    if (chosen) onSelect(chosen.path);
  }, [chosen, onSelect]);

  return (
    <Dialog open onOpenChange={(next) => { if (!next) onCancel(); }}>
      <DialogContent showCloseButton={false} className="max-w-xl">
        <DialogHeader className="space-y-0 text-left">
          <DialogTitle>{t("project.pathPicker.title", { machine: title })}</DialogTitle>
        </DialogHeader>

        <div className="flex flex-col gap-2 text-sm">
          {/*
            Above the tree, not beside `Select`: it is a way of *getting* somewhere, so it belongs
            with the thing it moves. Enter is the gesture here -- the button is for discoverability
            and for a pointer, and neither submits a form, because the dialog has none.
          */}
          <div className="flex items-center gap-2">
            <Input
              data-testid="path-input"
              className="h-8 font-mono text-xs md:text-xs"
              spellCheck={false}
              autoComplete="off"
              aria-label={t("project.pathPicker.pathAria")}
              placeholder={t("project.pathPicker.pathPlaceholder")}
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
              onFocus={() => { editing.current = true; }}
              onBlur={() => { editing.current = false; }}
              onKeyDown={(event) => {
                if (event.key !== "Enter") return;
                event.preventDefault();
                void go();
              }}
            />
            <Button variant="outline" size="sm" disabled={!typed.trim() || going} onClick={() => void go()}>
              {t("project.pathPicker.go")}
            </Button>
          </div>

          <div
            ref={setHost}
            data-testid="path-tree"
            className="cadre-path-tree h-[40vh] min-h-[12rem] overflow-hidden rounded bg-accent"
          />

          {/*
            `data-scenario-loading` the way `ArchivedSessionView` uses it: the scenario harness waits
            for the marker to clear before it calls the page ready, and without it every screenshot of
            this picker catches the empty box -- the tree loads two VS Code modules dynamically, which
            takes longer than the harness's own settle.
          */}
          {loading ? (
            <p role="status" data-scenario-loading="the path tree to load" className="text-xs text-muted-foreground">
              {t("project.pathPicker.listing")}
            </p>
          ) : null}

          {failed ? (
            <p role="alert" className="text-xs text-destructive">
              {failed.path
                ? t("project.pathPicker.errorPath", { path: failed.path, message: failed.message })
                : t("project.pathPicker.errorMachine", { message: failed.message })}
            </p>
          ) : null}

          {/* Entries the daemon withheld. Without this a truncated folder just looks small. */}
          {truncated ? (
            <p className="break-all text-xs text-muted-foreground">
              {t("project.pathPicker.truncated", { path: truncated })}
            </p>
          ) : null}

          {/* What `Select` will do, which the flat list never said. */}
          <p className="min-h-[1rem] break-all text-xs text-muted-foreground" data-testid="path-selection">
            {chosen
              ? t("project.pathPicker.selecting", { path: chosen.path })
              : t(select === "file" ? "project.pathPicker.selectNoFile" : "project.pathPicker.selectNothing")}
          </p>

          <div className="flex items-center justify-end gap-2">
            <Button variant="ghost" onClick={onCancel}>{t("project.pathPicker.cancel")}</Button>
            <Button disabled={!chosen} onClick={confirm}>{t("project.pathPicker.select")}</Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
