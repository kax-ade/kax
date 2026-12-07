import { useState } from "react";
import { Download } from "lucide-react";
import { useT } from "../../i18n/index.js";
import type { LocalImport } from "../workspacePages/StartActions.js";
import { Button } from "../ui/button.js";
import { useMachineMayBeShared } from "../use-remote-features.js";
import { Switch } from "../ui/switch.js";
import { useSessionState } from "../../react/context.js";
import { autoRegisterKey } from "../useAutoRegisterFolders.js";
import { isCautioned, isRefused } from "../folderVetting.js";
import type { MessageKey } from "../../i18n/index.js";

/**
 * Which folders are ticked: a starting rule (`base`), and the folders the reader set themselves. A
 * folder detected later follows `base`, so the setup's "suggested" stays suggested.
 *
 * - `none`: nothing ticked -- the Import projects page, where folders are chosen;
 * - `suggested`: every folder the machine judged ordinary (#1382). A folder it cautioned about -- gone,
 *   temporary, CADRE's own, the system's, a scratch folder -- starts unticked, and so does one still
 *   being asked about, so an import pressed before the answer cannot take a temp folder with it;
 * - `every`: every folder offered, cautioned or not -- what "Select all" means.
 *
 * A folder the reader ticked or unticked themselves keeps that state whatever the rule says.
 *
 * **Only the reader's own ticks write it.** The Auto register switch changes what is drawn, never
 * this, so switching it on and back off returns exactly the ticks that were there.
 */
interface Selection {
  base: "none" | "suggested" | "every";
  /**
   * The reader's own ticks, by folder, as the state they set -- not as a flip of the default, because
   * the default moves when a verdict arrives, and a flip would then undo the tick they had just made.
   */
  explicit: ReadonlyMap<string, boolean>;
}

type Folder = LocalImport["folders"][number];

/** The words for a caution, as a badge beside the folder. */
function cautionLabel(caution: string): MessageKey {
  switch (caution) {
    case "missing": return "settings.quickSetup.cautionMissing";
    case "temp": return "settings.quickSetup.cautionTemp";
    case "install": return "settings.quickSetup.cautionInstall";
    case "system": return "settings.quickSetup.cautionSystem";
    case "scratch": return "settings.quickSetup.cautionScratch";
    default: return "settings.quickSetup.cautionOther";
  }
}

/** Why a folder is not offered, in a sentence that says what to do instead. */
function refusalLabel(refusal: string): MessageKey {
  switch (refusal) {
    case "home": return "settings.quickSetup.refusedHome";
    case "contains-home": return "settings.quickSetup.refusedContainsHome";
    case "filesystem-root": return "settings.quickSetup.refusedRoot";
    case "system": return "settings.quickSetup.refusedSystem";
    default: return "settings.quickSetup.refusedOther";
  }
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
  const [selection, setSelection] = useState<Selection>(() => ({ base: standalone ? "none" : "suggested", explicit: new Map() }));
  const [error, setError] = useState<string>();
  // About sharing with a workspace, so only where this machine can be in one.
  const shared = useMachineMayBeShared();
  const key = (folder: Folder) => JSON.stringify([folder.machineId, folder.path]);
  // A tick is kept by the folder, not by its spelling: discovery names a folder after whichever of its
  // sessions came first, so `C:\Work\Notes` one refresh can be `c:/work/notes` the next.
  const tickKey = autoRegisterKey;
  // The machine's verdicts (#1382): a folder `project.add` would refuse is not offered at all -- it
  // is listed below the import with the reason instead -- and a cautioned one is offered unticked.
  // Ordinary folders first: the cautioned ones are the ones nobody meant, so they go to the bottom.
  const offered = importer.folders.filter((folder) => !isRefused(importer.verdict(folder)))
    .sort((a, b) => Number(isCautioned(importer.verdict(a))) - Number(isCautioned(importer.verdict(b))));
  const refused = importer.folders.filter((folder) => isRefused(importer.verdict(folder)));
  const vetting = importer.folders.some((folder) => importer.verdict(folder) === undefined);
  const suggested = (folder: Folder): boolean => {
    const verdict = importer.verdict(folder);
    // Only a folder the machine *answered* about is suggested: `null` (no answer came) might be the
    // home directory, and a ticked home directory is the defect this list exists to remove.
    return verdict !== undefined && verdict !== null && !isCautioned(verdict);
  };
  const startsTicked = (folder: Folder): boolean =>
    selection.base === "every" || (selection.base === "suggested" && suggested(folder));
  const ticked = (folder: Folder): boolean => selection.explicit.get(tickKey(folder)) ?? startsTicked(folder);
  const selected = offered.filter(ticked);
  const tick = (folder: Folder, on: boolean): void => setSelection((previous) => {
    const explicit = new Map(previous.explicit);
    explicit.set(tickKey(folder), on);
    return { ...previous, explicit };
  });
  const caution = (folder: Folder): string | undefined => importer.verdict(folder)?.caution;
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
    {vetting ? <p role="status" className="text-xs text-muted-foreground" data-testid="setup-import-vetting">{t("settings.quickSetup.vetting")}</p> : null}
    {offered.length && auto ? <div className="divide-y divide-divider" data-testid="setup-auto-register-list">{offered.map((folder) => <div key={key(folder)} className="flex min-w-0 items-start gap-3 py-3">
      <span className="min-w-0 flex-1"><span className="block text-sm font-medium">{folder.name}</span><span className="block break-all font-mono text-xs text-muted-foreground">{folder.path}</span>
        {caution(folder) !== undefined ? <span className="mt-1 block text-xs text-warn" data-testid="setup-import-caution">{t("settings.quickSetup.autoSkipped", { reason: t(cautionLabel(caution(folder)!)) })}</span> : null}</span>
      <span className="shrink-0 text-xs text-muted-foreground">{t("settings.quickSetup.sessions", { count: folder.sessionCount })}</span>
    </div>)}</div>
    : offered.length ? <>
      <label className="flex items-center gap-3 border-b border-divider pb-3 text-sm">
        <input type="checkbox" ref={(node) => { if (node) node.indeterminate = selected.length > 0 && selected.length < offered.length; }} checked={selected.length === offered.length} disabled={importer.busy} onChange={(event) => setSelection({ base: event.target.checked ? "every" : "none", explicit: new Map() })} />
        {t("settings.quickSetup.selectAll")}
      </label>
      <div className="divide-y divide-divider">{offered.map((folder) => <label key={key(folder)} className="flex min-w-0 items-start gap-3 py-3">
        <input type="checkbox" className="mt-1" checked={ticked(folder)} disabled={importer.busy} aria-label={folder.path} onChange={(event) => tick(folder, event.target.checked)} />
        <span className="min-w-0 flex-1"><span className="block text-sm font-medium">{folder.name}</span><span className="block break-all font-mono text-xs text-muted-foreground">{folder.path}</span>
          {caution(folder) !== undefined ? <span className="mt-1 block text-xs text-warn" data-testid="setup-import-caution">{t(cautionLabel(caution(folder)!))}</span> : null}</span>
        <span className="shrink-0 text-xs text-muted-foreground">{t("settings.quickSetup.sessions", { count: folder.sessionCount })}</span>
      </label>)}</div>
      {standalone ? null : importButton}
    </> : <p className="text-sm text-muted-foreground">{t("workspace.home.importNone")}</p>}
    {/*
      What is not offered, and why (#1382): the home directory used to be a tick that could only fail,
      with a notice titled "A version-control action failed" and an import button that stayed to fail
      again. It is left out of the list and said here instead.
    */}
    {refused.length ? <div className="space-y-2 border-t border-divider pt-3" data-testid="setup-import-refused">
      <p className="text-xs font-medium text-muted-foreground">{t("settings.quickSetup.refusedHeading")}</p>
      {refused.map((folder) => <p key={key(folder)} className="text-xs text-muted-foreground">
        <span className="block break-all font-mono">{folder.path}</span>
        <span className="block">{t(refusalLabel(importer.verdict(folder)?.refusal ?? ""))}</span>
      </p>)}
    </div> : null}
    {importer.result?.added.length ? <p className="text-sm text-ok">{t("settings.quickSetup.imported", { count: importer.result.added.length })}</p> : null}
    {importer.result?.failed.map((failure) => {
      const [before, after] = t("workspace.home.importFailed", { path: "\0", message: failure.message }).split("\0");
      return (
        <p role="alert" key={failure.path} className="break-all text-xs text-destructive">
          {before}
          <span className="font-mono">{failure.path}</span>
          {after}
        </p>
      );
    })}
    {error ? <p role="alert" className="break-all text-xs text-destructive">{error}</p> : null}
    {/*
      The page's import button: pinned to the bottom of the page's scroll area and always drawn --
      disabled while Auto register is on (it registers by itself) or nothing is ticked.
    */}
    {standalone ? <div data-testid="import-projects-actions" className="sticky bottom-0 -mx-6 !mt-auto border-t border-divider bg-card px-6 py-3">{importButton}</div> : null}
  </section>;
}
