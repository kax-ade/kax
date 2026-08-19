import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { Button } from "./ui/button.js";
import { useController } from "../react/context.js";
import { useT } from "../i18n/index.js";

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
  const t = useT();
  const controller = useController();
  const [roots, setRoots] = useState<RootsState | undefined>();
  const [dir, setDir] = useState<DirState | undefined>();
  const [showDotfiles, setShowDotfiles] = useState(false);
  /**
   * The failed listing, *and which path it was for*.
   *
   * A rejected browse deliberately leaves `dir` alone - abandoning the folder the user can still see
   * and act on would be a worse answer than keeping it - but that means the entries on screen belong
   * to a different path from the one that failed. The message has to name both, or a red line under
   * a working listing reads as "these entries are broken".
   */
  const [error, setError] = useState<{ path?: string; message: string } | undefined>();
  const [busy, setBusy] = useState(false);

  /**
   * The browse in flight, so a superseded one can be cancelled.
   *
   * Listing a directory is real work on the other machine - a `readdir` plus a stat per entry -
   * and a user clicking through a tree abandons most of what they ask for. `request.cancel` tells
   * the daemon to stop rather than finishing into a promise nobody awaits. Closing the picker
   * cancels the last one for the same reason.
   */
  const inFlight = useRef<AbortController | undefined>(undefined);
  const cancelInFlight = useCallback(() => {
    inFlight.current?.abort();
    inFlight.current = undefined;
  }, []);
  const aborted = (err: unknown) => err instanceof Error && err.name === "AbortError";

  const navigate = useCallback(async (path: string) => {
    cancelInFlight();
    const attempt = new AbortController();
    inFlight.current = attempt;
    setBusy(true);
    setError(undefined);
    try {
      const r = await controller.browseDir(machineId, path, { signal: attempt.signal });
      setDir({ path: r.path, parent: r.parent, entries: r.entries, truncated: r.truncated });
    } catch (err) {
      // A cancelled browse is not a failure to report: the user asked for something else.
      if (!aborted(err)) setError({ path, message: err instanceof Error ? err.message : String(err) });
    } finally {
      if (inFlight.current === attempt) inFlight.current = undefined;
      if (!attempt.signal.aborted) setBusy(false);
    }
  }, [cancelInFlight, controller, machineId]);

  useEffect(() => {
    const boot = new AbortController();
    inFlight.current = boot;
    void (async () => {
      try {
        const r = await controller.browseRoots(machineId, { signal: boot.signal });
        setRoots(r);
        // `navigate` supersedes `boot`, which has already settled; aborting a settled request is a
        // no-op, so the handover needs no special case.
        await navigate(initialPath ?? r.home);
      } catch (err) {
        if (!aborted(err)) setError({ message: err instanceof Error ? err.message : String(err) });
      }
    })();
  }, [controller, machineId, initialPath, navigate]);

  // Unmount is a cancellation: a closed panel must stop a listing it will never render.
  useEffect(() => cancelInFlight, [cancelInFlight]);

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
          <DialogTitle className="text-sm">{t("project.pathPicker.title", { machine: machineId })}</DialogTitle>
          <Button variant="ghost" size="icon" aria-label={t("project.pathPicker.closeAria")} onClick={onCancel}>
            <span aria-hidden>x</span>
          </Button>
        </DialogHeader>

        <div className="flex flex-col gap-2 text-sm">
          <div className="flex items-center gap-2 text-xs">
            <select aria-label={t("project.pathPicker.rootAria")} value={roots?.roots.find((r) => dir?.path.startsWith(r.path))?.path ?? ""}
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
              <input type="checkbox" aria-label={t("project.pathPicker.dotfilesAria")} checked={showDotfiles} onChange={(e) => setShowDotfiles(e.target.checked)} />
              <span>{t("project.pathPicker.dotfilesLabel")}</span>
            </label>
          </div>

          {/*
            `role="group"`, not `role="listbox"`. It declared one for years with `button` children,
            no `option` roles, no `aria-selected` and no arrow-key handling - a listbox contract
            announced to assistive tech and then not honoured, which is worse than the plain grouping
            these buttons actually are.
          */}
          <div className="max-h-[40vh] min-h-[10rem] overflow-auto rounded bg-accent" role="group" aria-label={t("project.pathPicker.entriesAria")}>
            {/*
              Which of the three reasons there is nothing to show. An empty box was indistinguishable
              between "still listing", "this folder holds nothing" and "everything in it is a dotfile
              and dotfiles are hidden" - and the third is reachable in one click on any `.config`.
            */}
            {filtered.length === 0 ? (
              <p className="px-2 py-1 text-xs text-muted-foreground">
                {busy
                  ? t("project.pathPicker.listing")
                  : !dir
                    // Nothing listed and nothing in flight: the first browse failed, and the line
                    // below says which path and why. Claiming to still be listing would be the
                    // *third* wrong answer for an empty box.
                    ? (error ? t("project.pathPicker.nothingListed") : t("project.pathPicker.listing"))
                    : dir.entries.length > 0
                      ? t("project.pathPicker.dotfilesOnly", { count: dir.entries.length })
                      : t("project.pathPicker.empty")}
              </p>
            ) : null}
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
            {dir?.truncated ? <p className="px-2 py-1 text-xs text-muted-foreground">{t("project.pathPicker.truncated")}</p> : null}
          </div>

          {error ? (
            <p role="alert" className="text-[10px] text-destructive">
              {/* Whole sentences, not a stem plus a " Still showing …" tail: a lone trailing clause
                  is untranslatable on its own, and only the path failure ever grows one. */}
              {error.path
                ? (dir
                    ? t("project.pathPicker.errorPathStillShowing", { path: error.path, message: error.message, shown: dir.path })
                    : t("project.pathPicker.errorPath", { path: error.path, message: error.message }))
                : t("project.pathPicker.errorMachine", { message: error.message })}
            </p>
          ) : null}

          <div className="flex items-center justify-end gap-2">
            <Button variant="ghost" onClick={onCancel}>{t("project.pathPicker.cancel")}</Button>
            {dir?.parent ? <Button variant="outline" disabled={busy} onClick={() => void navigate(dir.parent!)}>{t("project.pathPicker.up")}</Button> : null}
            <Button disabled={!canSelect || busy} onClick={() => dir && onSelect(dir.path)}>{t("project.pathPicker.select")}</Button>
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
