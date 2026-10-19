import { useState } from "react";
import { Download } from "lucide-react";
import { useT } from "../../i18n/index.js";
import type { LocalImport } from "../workspacePages/StartActions.js";
import { Button } from "../ui/button.js";
import { useMachineMayBeShared } from "../use-remote-features.js";
import { Switch } from "../ui/switch.js";
import { useSessionState } from "../../react/context.js";
import { autoRegisterKey } from "../useAutoRegisterFolders.js";

/**
 * Which folders are ticked: everything or nothing to start with (`base`), and the folders the reader
 * flipped from that. A folder detected later follows `base`, so the setup's "all" stays all.
 *
 * **Only the reader's own ticks write it.** The Auto register switch changes what is drawn, never
 * this, so switching it on and back off returns exactly the ticks that were there.
 */
interface Selection {
  base: "all" | "none";
  flipped: ReadonlySet<string>;
}

/**
 * `standalone`: drawn on the Import projects page rather than in the setup. The switch there waits for
 * the page to close, as the setup's waits for the setup (`useAutoRegisterFolders`), so its hint says
 * "when you leave this page" instead of "when you finish setup";
 * no folder starts ticked, because the page is where folders are *chosen*; and the import button is
 * pinned to the bottom of the page and always drawn, so a long list never scrolls it away.
 */
export function SessionImport({ importer, standalone = false }: { importer: LocalImport; standalone?: boolean }) {
  const t = useT();
  const [selection, setSelection] = useState<Selection>(() => ({ base: standalone ? "none" : "all", flipped: new Set() }));
  const [error, setError] = useState<string>();
  // About sharing with a workspace, so only where this machine can be in one.
  const shared = useMachineMayBeShared();
  const key = (folder: LocalImport["folders"][number]) => JSON.stringify([folder.machineId, folder.path]);
  // A tick is kept by the folder, not by its spelling: discovery names a folder after whichever of its
  // sessions came first, so `C:\Work\Notes` one refresh can be `c:/work/notes` the next.
  const tickKey = autoRegisterKey;
  const ticked = (folder: LocalImport["folders"][number]): boolean =>
    (selection.base === "all") !== selection.flipped.has(tickKey(folder));
  const selected = importer.folders.filter(ticked);
  const tick = (folder: LocalImport["folders"][number], on: boolean): void => setSelection((previous) => {
    const flipped = new Set(previous.flipped);
    if (on === (previous.base === "all")) flipped.delete(tickKey(folder));
    else flipped.add(tickKey(folder));
    return { ...previous, flipped };
  });
  /*
    **Auto register** (`SessionState.autoRegisterFolders`). On, every folder below becomes a project
    once the setup closes (`useAutoRegisterFolders`), so a checkbox per folder would offer a choice
    that is not being made: the list is drawn as what will happen, and the import button goes. Off,
    the step is the manual import it always was, and skipping it leaves the workspace empty.
  */
  const auto = useSessionState((s) => s.autoRegisterFolders);
  const setAuto = useSessionState((s) => s.setAutoRegisterFolders);
  const importButton = <Button variant="outline" disabled={importer.busy || !selected.length || (standalone && auto)} onClick={() => { setError(undefined); void importer.run(selected).catch((cause: unknown) => setError(String(cause))); }}><Download aria-hidden />{t(importer.busy ? "workspace.home.importing" : "settings.quickSetup.importSelected", { count: selected.length })}</Button>;
  return <section className={standalone ? "flex min-w-0 flex-1 flex-col space-y-4" : "min-w-0 space-y-4"} data-testid="setup-session-import">
    <div className="flex items-start justify-between gap-4 border-b border-divider pb-4">
      <div className="min-w-0">
        <label htmlFor="setup-auto-register" className="text-sm font-medium">{t("settings.quickSetup.autoRegister")}</label>
        <p id="setup-auto-register-hint" className="mt-1 text-xs text-muted-foreground">{t(standalone
          ? auto ? "workspace.page.importAutoOnHint" : "workspace.home.autoRegisterOffHint"
          : auto ? "settings.quickSetup.autoRegisterOnHint" : "settings.quickSetup.autoRegisterOffHint")}</p>
      </div>
      <Switch id="setup-auto-register" aria-describedby="setup-auto-register-hint" checked={auto} onCheckedChange={setAuto} />
    </div>
    {shared ? <p className="text-xs text-muted-foreground">{t("settings.quickSetup.importNotice")}</p> : null}
    {importer.folders.length && auto ? <div className="divide-y divide-divider" data-testid="setup-auto-register-list">{importer.folders.map((folder) => <div key={key(folder)} className="flex min-w-0 items-start gap-3 py-3">
      <span className="min-w-0 flex-1"><span className="block text-sm font-medium">{folder.name}</span><span className="block break-all font-mono text-xs text-muted-foreground">{folder.path}</span></span>
      <span className="shrink-0 text-xs text-muted-foreground">{t("settings.quickSetup.sessions", { count: folder.sessionCount })}</span>
    </div>)}</div>
    : importer.folders.length ? <>
      <label className="flex items-center gap-3 border-b border-divider pb-3 text-sm">
        <input type="checkbox" ref={(node) => { if (node) node.indeterminate = selected.length > 0 && selected.length < importer.folders.length; }} checked={selected.length === importer.folders.length} disabled={importer.busy} onChange={(event) => setSelection({ base: event.target.checked ? "all" : "none", flipped: new Set() })} />
        {t("settings.quickSetup.selectAll")}
      </label>
      <div className="divide-y divide-divider">{importer.folders.map((folder) => <label key={key(folder)} className="flex min-w-0 items-start gap-3 py-3">
        <input type="checkbox" className="mt-1" checked={ticked(folder)} disabled={importer.busy} aria-label={folder.path} onChange={(event) => tick(folder, event.target.checked)} />
        <span className="min-w-0 flex-1"><span className="block text-sm font-medium">{folder.name}</span><span className="block break-all font-mono text-xs text-muted-foreground">{folder.path}</span></span>
        <span className="shrink-0 text-xs text-muted-foreground">{t("settings.quickSetup.sessions", { count: folder.sessionCount })}</span>
      </label>)}</div>
      {standalone ? null : importButton}
    </> : <p className="text-sm text-muted-foreground">{t("workspace.home.importNone")}</p>}
    {importer.result?.added.length ? <p className="text-sm text-ok">{t("settings.quickSetup.imported", { count: importer.result.added.length })}</p> : null}
    {importer.result?.failed.map((failure) => <p role="alert" key={failure.path} className="break-all text-xs text-destructive">{t("workspace.home.importFailed", failure)}</p>)}
    {error ? <p role="alert" className="break-all text-xs text-destructive">{error}</p> : null}
    {/*
      The page's import button: pinned to the bottom of the page's scroll area and always drawn --
      disabled while Auto register is on (it registers by itself) or nothing is ticked.
    */}
    {standalone ? <div data-testid="import-projects-actions" className="sticky bottom-0 -mx-6 !mt-auto border-t border-divider bg-card px-6 py-3">{importButton}</div> : null}
  </section>;
}
