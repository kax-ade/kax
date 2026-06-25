import { useCallback, useEffect, useMemo, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { Button } from "./ui/button.js";
import { useController } from "../react/context.js";

export interface PathPickerProps {
  machineId: string;
  select: "directory" | "file" | "both";
  initialPath?: string;
  onSelect: (path: string) => void;
  onCancel: () => void;
}

interface Entry { name: string; path: string; isDir: boolean; }
interface DirState { path: string; parent: string | null; entries: Entry[]; truncated?: boolean; }
interface RootsState { home: string; roots: { name: string; path: string }[]; separator: string; }

export function PathPicker({ machineId, select, initialPath, onSelect, onCancel }: PathPickerProps) {
  const controller = useController();
  const [roots, setRoots] = useState<RootsState | undefined>();
  const [dir, setDir] = useState<DirState | undefined>();
  const [showDotfiles, setShowDotfiles] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);

  const navigate = useCallback(async (path: string) => {
    setBusy(true);
    setError(undefined);
    try {
      const r = await controller.browseDir(machineId, path);
      setDir({ path: r.path, parent: r.parent, entries: r.entries, truncated: r.truncated });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [controller, machineId]);

  useEffect(() => {
    void (async () => {
      try {
        const r = await controller.browseRoots(machineId);
        setRoots(r);
        await navigate(initialPath ?? r.home);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    })();
  }, [controller, machineId, initialPath, navigate]);

  const filtered = useMemo(() => {
    if (!dir) return [];
    return showDotfiles ? dir.entries : dir.entries.filter((e) => !e.name.startsWith("."));
  }, [dir, showDotfiles]);

  const breadcrumb = useMemo(() => splitBreadcrumb(dir?.path ?? "", roots?.separator ?? "/"), [dir, roots]);

  const canSelect = !!dir && (select === "directory" ? true : false); // current cwd is a directory
  const isFileSelectable = (e: Entry) => (select === "file" || select === "both") && !e.isDir;
  const isDirSelectable = (e: Entry) => (select === "directory" || select === "both") && e.isDir;

  return (
    <Dialog open onOpenChange={(next) => { if (!next) onCancel(); }}>
      <DialogContent showCloseButton={false} className="max-w-xl">
        <DialogHeader className="flex-row items-center justify-between space-y-0 text-left">
          <DialogTitle className="text-sm">Browse {machineId}</DialogTitle>
          <Button variant="ghost" size="icon" aria-label="close path picker" onClick={onCancel}>
            <span aria-hidden>x</span>
          </Button>
        </DialogHeader>

        <div className="flex flex-col gap-2 text-sm">
          <div className="flex items-center gap-2 text-xs">
            <select aria-label="root" value={roots?.roots.find((r) => dir?.path.startsWith(r.path))?.path ?? ""}
              onChange={(e) => void navigate(e.target.value)}>
              {(roots?.roots ?? []).map((r) => <option key={r.path} value={r.path}>{r.name}</option>)}
            </select>
            <div className="flex flex-wrap items-center gap-1">
              {breadcrumb.map((seg, i) => (
                <button key={`${seg.path}-${i}`} className="underline-offset-2 hover:underline" onClick={() => void navigate(seg.path)}>
                  {seg.label}
                </button>
              ))}
            </div>
            <label className="ml-auto inline-flex items-center gap-1">
              <input type="checkbox" aria-label="show dotfiles" checked={showDotfiles} onChange={(e) => setShowDotfiles(e.target.checked)} />
              <span>dotfiles</span>
            </label>
          </div>

          <div className="max-h-[40vh] min-h-[10rem] overflow-auto rounded border border-border" role="listbox" aria-label="directory entries">
            {filtered.map((e) => {
              const disabled = (e.isDir && !(select === "directory" || select === "both")) ? false : (!e.isDir && !isFileSelectable(e));
              return (
                <button
                  key={e.path}
                  type="button"
                  disabled={!e.isDir && !isFileSelectable(e)}
                  onClick={() => {
                    if (e.isDir) return void navigate(e.path);
                    if (isFileSelectable(e)) onSelect(e.path);
                  }}
                  className={`flex w-full items-center gap-2 px-2 py-1 text-left ${disabled ? "opacity-40" : "hover:bg-accent"}`}
                >
                  <span aria-hidden>{e.isDir ? "[D]" : "[F]"}</span>
                  <span>{e.name}</span>
                </button>
              );
            })}
            {dir?.truncated ? <p className="px-2 py-1 text-xs text-muted-foreground">... truncated</p> : null}
          </div>

          {error ? <p className="text-[10px] text-destructive">{error}</p> : null}

          <div className="flex items-center justify-end gap-2">
            <Button variant="ghost" onClick={onCancel}>Cancel</Button>
            {dir?.parent ? <Button variant="outline" disabled={busy} onClick={() => void navigate(dir.parent!)}>Up</Button> : null}
            <Button disabled={!canSelect || busy} onClick={() => dir && onSelect(dir.path)}>Select</Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function splitBreadcrumb(path: string, sep: string): { label: string; path: string }[] {
  if (!path) return [];
  const segs = path.split(sep).filter((x, i) => i === 0 || x.length > 0);
  const out: { label: string; path: string }[] = [];
  let acc = "";
  for (const s of segs) {
    acc = acc ? `${acc}${sep}${s}` : (s || sep);
    out.push({ label: s || sep, path: acc });
  }
  return out;
}
