import { useEffect, useMemo, useState } from "react";
import type { Controller } from "../store/controller.js";
import type { BundledFileManager } from "../plugins/bundled/fileManagerTypes.js";
import { useController, useSessionState } from "../react/context.js";
import { useT } from "../i18n/index.js";
import type { PathPickerProps } from "./PathPicker.js";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { Button } from "./ui/button.js";

type Roots = Awaited<ReturnType<Controller["browseRoots"]>>;

export function RemotePathPicker({ machineId, machineName, select, initialPath, onSelect, onCancel, Manager }: PathPickerProps & { Manager: BundledFileManager }) {
  const t = useT();
  const controller = useController();
  const name = useSessionState(s => s.machines.get(machineId)?.name ?? s.machineNames[machineId]);
  const [roots, setRoots] = useState<Roots>();
  const [failed, setFailed] = useState(false);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    void controller.browseRoots(machineId, { signal: abort.signal }).then(answer => {
      if (!abort.signal.aborted) setRoots(answer);
    }, () => { if (!abort.signal.aborted) setFailed(true); });
    return () => abort.abort();
  }, [controller, machineId, attempt]);
  const places = useMemo(() => roots?.roots.map(root => ({ ...root, isDir: true })), [roots]);
  const provider = useMemo(() => ({
    async list(path: string, signal?: AbortSignal) {
      if (!path) return { path: "", parent: null, entries: places ?? [] };
      const listing = await controller.browseDir(machineId, path, { signal, stat: true });
      return { ...listing, parent: places?.some(root => root.path === listing.path) ? null : listing.parent };
    },
  }), [controller, machineId, places]);
  return <Dialog open onOpenChange={open => { if (!open) onCancel(); }}>
    <DialogContent showCloseButton={false} className="max-w-4xl gap-0 overflow-hidden p-0">
      <DialogHeader className="border-b border-divider px-4 py-3 text-left">
        <DialogTitle>{t("project.pathPicker.title", { machine: machineName ?? name ?? machineId })}</DialogTitle>
      </DialogHeader>
      <div className="h-[min(68vh,680px)] min-h-0">
        {roots ? <Manager provider={provider} initialPath={initialPath || roots.home || places?.[0]?.path || ""}
          places={places} mode={select} title={t("session.sessionHeader.files")} onSelect={entry => onSelect(entry.path)} onCancel={onCancel} />
          : <div className="flex h-full flex-col items-center justify-center gap-3">
            {failed ? <><p role="alert">{t("session.sessionHeader.filesUnavailable")}</p>
              <Button onClick={() => { setFailed(false); retry(n => n + 1); }}>{t("session.sessionHeader.filesRetry")}</Button></>
              : <p role="status">{t("project.pathPicker.listing")}</p>}
            <Button variant="ghost" onClick={onCancel}>{t("project.pathPicker.cancel")}</Button>
          </div>}
      </div>
    </DialogContent>
  </Dialog>;
}
