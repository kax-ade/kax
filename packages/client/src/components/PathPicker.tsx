import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowRight, LoaderCircle } from "lucide-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { Button } from "./ui/button.js";
import { Input } from "./ui/input.js";
import { useController, useSessionState } from "../react/context.js";
import { useT } from "../i18n/index.js";
import { createPathTree, type PathNode, type PathTreeHandle } from "./pathTree.js";
import { FilePathTooltip, Tooltip } from "./ui/tooltip.js";

export interface PathPickerProps {
  machineId: string;
  machineName?: string;
  select: "directory" | "file" | "both";
  initialPath?: string;
  onSelect: (path: string) => void;
  onCancel: () => void;
}

/** Preserved in-app picker for remote machines and clients without a native desktop dialog. */
export function PathPicker({ machineId, machineName, select, initialPath, onSelect, onCancel }: PathPickerProps) {
  const t = useT();
  const controller = useController();
  const rosterName = useSessionState((s) => s.machines.get(machineId)?.name ?? s.machineNames[machineId]);
  const title = machineName ?? rosterName ?? machineId;
  // A portal may attach after the first effect; state makes the host available to initialization.
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const tree = useRef<PathTreeHandle | undefined>(undefined);
  const [chosen, setChosen] = useState<PathNode>();
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState<{ path: string; message: string }>();
  const [truncated, setTruncated] = useState<string>();
  const [typed, setTyped] = useState(initialPath ?? "");
  const editing = useRef(false);
  const pathEdits = useRef(0);
  const [going, setGoing] = useState(false);
  const latest = useRef({ onSelect, onCancel });
  latest.current = { onSelect, onCancel };
  const listingFailed = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!host) return;
    let disposed = false;
    let initializing = true;
    const openingRevision = pathEdits.current;
    let handle: PathTreeHandle | undefined;
    const boot = new AbortController();
    setChosen(undefined);
    setFailed(undefined);
    setTruncated(undefined);
    setLoading(true);
    setGoing(false);
    listingFailed.current = undefined;

    void (async () => {
      try {
        const answer = await controller.browseRoots(machineId, { signal: boot.signal });
        if (disposed) return;
        const roots = answer.roots.map((root) => ({ path: root.path, name: root.name, isDir: true }));
        handle = await createPathTree(host, {
          select,
          separator: answer.separator,
          ariaLabel: t("project.pathPicker.entriesAria"),
          source: {
            roots: async () => roots,
            children: async (path, signal) => {
              const listed = await controller.browseDir(machineId, path, { signal });
              return {
                entries: listed.entries.map((entry) => ({ path: entry.path, name: entry.name, isDir: entry.isDir })),
                truncated: listed.truncated,
              };
            },
          },
          onSelect: (node) => {
            if (!disposed) {
              setChosen(node);
              if (node && !editing.current && (!initializing || pathEdits.current === openingRevision)) {
                setTyped(node.path);
              }
            }
          },
          onConfirm: (node) => { if (!disposed) latest.current.onSelect(node.path); },
          onError: (path, message) => {
            if (!disposed) {
              listingFailed.current = path;
              setFailed({ path, message });
            }
          },
          onListed: (path) => {
            if (!disposed) {
              if (listingFailed.current === path) listingFailed.current = undefined;
              setFailed((current) => current?.path === path ? undefined : current);
            }
          },
          onTruncated: (path) => { if (!disposed) setTruncated(path); },
        });
        if (disposed) return handle.dispose();
        tree.current = handle;
        const open = initialPath ?? answer.home;
        const found = await handle.reveal(open);
        if (disposed) return;
        if (found) {
          if (pathEdits.current === openingRevision) setTyped(open);
        }
        else if (!listingFailed.current) {
          setFailed({ path: open, message: t(select === "file" ? "project.pathPicker.noSuchFile" : "project.pathPicker.noSuchPath") });
        }
        if (!editing.current && pathEdits.current === openingRevision) handle.focus();
      } catch (error) {
        if (!disposed) setFailed({ path: "", message: error instanceof Error ? error.message : String(error) });
      } finally {
        initializing = false;
        if (!disposed) setLoading(false);
      }
    })();

    return () => {
      disposed = true;
      boot.abort();
      tree.current = undefined;
      handle?.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- initialPath opens once; subsequent edits belong to the user
  }, [controller, machineId, select, host, t]);

  const go = useCallback(async () => {
    const target = typed;
    const handle = tree.current;
    if (!target || !handle || going || loading) return;
    setGoing(true);
    listingFailed.current = undefined;
    try {
      const found = await handle.reveal(target);
      if (tree.current !== handle) return;
      if (found && !listingFailed.current) setFailed(undefined);
      if (found) {
        editing.current = false;
        handle.focus();
      } else if (!listingFailed.current) {
        setFailed({ path: target, message: t(select === "file" ? "project.pathPicker.noSuchFile" : "project.pathPicker.noSuchPath") });
      }
    } finally {
      if (tree.current === handle) setGoing(false);
    }
  }, [typed, select, t, going, loading]);

  return <Dialog open onOpenChange={(next) => { if (!next) onCancel(); }}>
    <DialogContent initialFocus={false} showCloseButton={false} className="max-w-xl gap-0 overflow-hidden p-0">
      <DialogHeader className="px-4 pb-3 pt-4 text-left">
        <DialogTitle>{t("project.pathPicker.title", { machine: title })}</DialogTitle>
      </DialogHeader>
      <div className="flex items-center gap-1 border-b border-divider px-3 pb-3">
        <Input data-testid="path-input" className="h-8 min-w-0 flex-1 font-mono text-xs md:text-xs"
          spellCheck={false} autoComplete="off" aria-label={t("project.pathPicker.pathAria")}
          placeholder={t("project.pathPicker.pathPlaceholder")} value={typed}
          onChange={(event) => { pathEdits.current += 1; setTyped(event.target.value); }}
          onFocus={() => { editing.current = true; }} onBlur={() => { editing.current = false; }}
          onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); void go(); } }} />
        <Tooltip label={t("project.pathPicker.go")}><Button variant="ghost" size="icon" className="size-8 shrink-0"
          aria-label={t("project.pathPicker.go")}
          disabled={!typed || going || loading} onClick={() => void go()}>
          {going ? <LoaderCircle className="size-3.5 animate-spin" /> : <ArrowRight className="size-3.5" />}
        </Button></Tooltip>
      </div>
      <div className="relative min-h-0">
        <div ref={setHost} data-testid="path-tree" className="cadre-path-tree scrollbar-monaco h-[40vh] min-h-48 overflow-y-auto overflow-x-hidden bg-background py-1" />
        {loading ? <div data-scenario-loading="the path tree to load" role="status"
          className="pointer-events-none absolute inset-0 flex items-center justify-center gap-2 text-xs text-muted-foreground">
          <LoaderCircle className="size-3.5 animate-spin" />{t("project.pathPicker.listing")}
        </div> : null}
      </div>
      <div className="flex flex-col gap-2 border-t border-divider px-4 py-3">
        {failed ? <p role="alert" className="break-all text-xs text-destructive">{failed.path
          ? t("project.pathPicker.errorPath", { path: failed.path, message: failed.message })
          : t("project.pathPicker.errorMachine", { message: failed.message })}</p> : null}
        {truncated ? <p className="break-all text-xs text-muted-foreground">{t("project.pathPicker.truncated", { path: truncated })}</p> : null}
        <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
          <FilePathTooltip label={chosen?.path} anchorClassName="min-w-0 flex-[1_1_10rem]">
            <p data-testid="path-selection" className="min-w-0 flex-[1_1_10rem] truncate text-xs text-muted-foreground">
              {chosen ? t("project.pathPicker.selecting", { path: chosen.path })
                : t(select === "file" ? "project.pathPicker.selectNoFile" : "project.pathPicker.selectNothing")}
            </p>
          </FilePathTooltip>
          <Button variant="ghost" size="sm" onClick={onCancel}>{t("project.pathPicker.cancel")}</Button>
          <Button size="sm" disabled={!chosen} onClick={() => { if (chosen) onSelect(chosen.path); }}>{t("project.pathPicker.select")}</Button>
        </div>
      </div>
    </DialogContent>
  </Dialog>;
}
