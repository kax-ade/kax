import { useState } from "react";
import { Download } from "lucide-react";
import { useT } from "../../i18n/index.js";
import type { LocalImport } from "../workspacePages/StartActions.js";
import { Button } from "../ui/button.js";
import { useMachineMayBeShared } from "../use-remote-features.js";

export function SessionImport({ importer }: { importer: LocalImport }) {
  const t = useT();
  const [excluded, setExcluded] = useState(new Set<string>());
  const [error, setError] = useState<string>();
  // About sharing with a workspace, so only where this machine can be in one.
  const shared = useMachineMayBeShared();
  const key = (folder: LocalImport["folders"][number]) => JSON.stringify([folder.machineId, folder.path]);
  const selected = importer.folders.filter((folder) => !excluded.has(key(folder)));
  return <section className="min-w-0 space-y-4" data-testid="setup-session-import">
    {shared ? <p className="text-xs text-muted-foreground">{t("settings.quickSetup.importNotice")}</p> : null}
    {importer.folders.length ? <>
      <label className="flex items-center gap-3 border-b border-divider pb-3 text-sm">
        <input type="checkbox" ref={(node) => { if (node) node.indeterminate = selected.length > 0 && selected.length < importer.folders.length; }} checked={selected.length === importer.folders.length} disabled={importer.busy} onChange={(event) => setExcluded(event.target.checked ? new Set() : new Set(importer.folders.map(key)))} />
        {t("settings.quickSetup.selectAll")}
      </label>
      <div className="divide-y divide-divider">{importer.folders.map((folder) => <label key={key(folder)} className="flex min-w-0 items-start gap-3 py-3">
        <input type="checkbox" className="mt-1" checked={!excluded.has(key(folder))} disabled={importer.busy} aria-label={folder.path} onChange={(event) => setExcluded((previous) => { const next = new Set(previous); if (event.target.checked) next.delete(key(folder)); else next.add(key(folder)); return next; })} />
        <span className="min-w-0 flex-1"><span className="block text-sm font-medium">{folder.name}</span><span className="block break-all font-mono text-xs text-muted-foreground">{folder.path}</span></span>
        <span className="shrink-0 text-xs text-muted-foreground">{t("settings.quickSetup.sessions", { count: folder.sessionCount })}</span>
      </label>)}</div>
      <Button variant="outline" disabled={importer.busy || !selected.length} onClick={() => { setError(undefined); void importer.run(selected).catch((cause: unknown) => setError(String(cause))); }}><Download aria-hidden />{t(importer.busy ? "workspace.home.importing" : "settings.quickSetup.importSelected", { count: selected.length })}</Button>
    </> : <p className="text-sm text-muted-foreground">{t("workspace.home.importNone")}</p>}
    {importer.result?.added.length ? <p className="text-sm text-ok">{t("settings.quickSetup.imported", { count: importer.result.added.length })}</p> : null}
    {importer.result?.failed.map((failure) => <p role="alert" key={failure.path} className="break-all text-xs text-destructive">{t("workspace.home.importFailed", failure)}</p>)}
    {error ? <p role="alert" className="break-all text-xs text-destructive">{error}</p> : null}
  </section>;
}
