import { useEffect, useRef, useState } from "react";
import type { BranchPoint, SessionRewindResultMsg, SessionSummary } from "@cadre/protocol";
import { useController, useSessionState, useStoreApi } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { FORK_DRAFT_PREFIX } from "../../store/forkDrafts.js";
import type { ForkDraft } from "../../store/forkDrafts.js";
import { configWritesSettled } from "../../store/store.js";
import { openDraftPane } from "../../workbench/openDraft.js";
import { Button } from "../ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog.js";

/** Preview and apply share one durable operation ID. Applying creates an editable recovery, and
 * never creates a continuation or sends input. Only the recovered composer's Send can do those. */
export function RewindDialog({ source, at, onClose }: { source: SessionSummary; at: BranchPoint | undefined; onClose: () => void }) {
  return <RewindConfirmation key={JSON.stringify([source.machineId, source.sessionId, at])} source={source} at={at} onClose={onClose} />;
}

function RewindConfirmation({ source, at, onClose }: { source: SessionSummary; at: BranchPoint | undefined; onClose: () => void }) {
  const t = useT();
  const controller = useController();
  const store = useStoreApi();
  const [requestId] = useState(() => crypto.randomUUID());
  const [contextId] = useState(() => store.getState().active.contextId);
  const currentContext = useSessionState((state) => state.active.contextId);
  const access = useSessionState((state) => state.machineAccess.get(source.machineId));
  const connection = useSessionState((state) => state.connection);
  const [preview, setPreview] = useState<SessionRewindResultMsg>();
  const [error, setError] = useState<string>();
  const [fileSelection, setFileSelection] = useState<string[]>([]);
  const [selectionFrozen, setSelectionFrozen] = useState(false);
  const frozenApply = useRef<ForkDraft | undefined>(undefined);
  const [busy, setBusy] = useState(true);
  const applying = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const available = (selectionFrozen || (source.tracked === true && source.state !== "occupied" && source.suspension === undefined))
    && (access === undefined || access === "write") && connection === "connected" && currentContext === contextId;
  useEffect(() => {
    let active = true;
    if (applying.current || selectionFrozen) return;
    setPreview(undefined); setFileSelection([]);
    if (at === undefined || !available) { setError(t("session.rewind.unavailable")); setBusy(false); return; }
    setBusy(true);
    void controller.rewindSession({ sessionId: source.sessionId, machineId: source.machineId, requestId, action: "preview", at }).then((result) => {
      if (!active) return;
      if (result.outcome !== "preview" || !result.recovery || !result.version) setError(result.error ?? t("session.rewind.unavailable"));
      else { setPreview(result); setFileSelection([]); setError(undefined); }
    }).catch((cause: unknown) => { if (active) setError(cause instanceof Error ? cause.message : String(cause)); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [at, available, controller, requestId, source.sessionId, source.machineId, selectionFrozen, t]);

  async function apply() {
    if (!available || !at || !preview?.version || busy || applying.current) return;
    applying.current = true; setBusy(true); setError(undefined);
    const id = `${FORK_DRAFT_PREFIX}rewind:${requestId}`;
    let dispatched = frozenApply.current !== undefined;
    try {
      // Save the operation reference before stopping. A lost reply/reload can retry this same ID.
      if (!frozenApply.current) store.getState().setForkDraft(id, { contextId, source, vendor: source.vendor, model: source.model,
        seed: preview.recovery!.seed, text: preview.recovery!.prompt.text, events: [],
        rewind: { requestId, at, inputIndex: 0, version: preview.version, applyPending: false, fileSelection } });
      if (!await configWritesSettled()) throw new Error(t("session.rewind.saveFailed"));
      if (!mounted.current || store.getState().active.contextId !== contextId || store.getState().connection !== "connected"
        || (store.getState().machineAccess.get(source.machineId) !== undefined && store.getState().machineAccess.get(source.machineId) !== "write")
        || store.getState().forkDrafts[id]?.rewind?.requestId !== requestId) {
        throw new Error(t("session.rewind.unavailable"));
      }
      const saved = store.getState().forkDrafts[id]!;
      store.getState().setForkDraft(id, { ...saved, rewind: { ...saved.rewind!, applyPending: true } });
      frozenApply.current = saved;
      setSelectionFrozen(true);
      dispatched = true;
      const result = await controller.rewindSession({ sessionId: saved.source.sessionId, machineId: saved.source.machineId, requestId, action: "apply",
        at: saved.rewind!.at, expectedVersion: saved.rewind!.version, fileSelection: saved.rewind!.fileSelection });
      if (result.outcome !== "applied" || !result.recovery) {
        throw new Error(`${result.error ?? t("session.rewind.unavailable")}${result.sourceSuspended ? ` ${t("session.rewind.sourceSuspended")}` : ""}`);
      }
      // Preserve the durable reference even when the user changed workspace during the stop.
      store.getState().setForkDraft(id, { contextId, source, vendor: source.vendor, model: source.model,
        seed: result.recovery.seed, text: result.recovery.prompt.text, events: [],
        rewind: { ...saved.rewind!, applyPending: undefined, recovery: result.recovery } });
      if (mounted.current && store.getState().active.contextId === contextId) { store.getState().setActiveDraft(id); await openDraftPane(id); }
      if (mounted.current) onClose();
    } catch (cause) {
      if (!dispatched && store.getState().forkDrafts[id]?.rewind?.requestId === requestId) store.getState().setForkDraft(id, undefined);
      setError(cause instanceof Error ? cause.message : String(cause));
    }
    finally { applying.current = false; setBusy(false); }
  }
  return <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
    <DialogContent data-testid="rewind-dialog">
      <DialogHeader><DialogTitle>{t("session.rewind.title")}</DialogTitle>
        <DialogDescription>{t("session.rewind.warning")}</DialogDescription></DialogHeader>
      <p role="note" className="text-sm text-muted-foreground">{t(preview?.recovery?.filePreview?.state === "available" ? "session.rewind.filesOptional" : "session.rewind.filesUnavailable")}</p>
      {preview?.recovery?.filePreview?.state === "unavailable" && <p className="text-xs text-muted-foreground">{preview.recovery.filePreview.reason}</p>}
      {preview?.recovery?.filePreview?.state === "available" && <fieldset disabled={busy || selectionFrozen} data-testid="rewind-file-selection" className="max-h-48 overflow-auto rounded border p-3 text-sm">
        <legend>{t("session.rewind.restoreFiles")}</legend>
        {preview.recovery.filePreview.files.length === 0 && <p>{t("session.rewind.noFiles")}</p>}
        {preview.recovery.filePreview.files.map((file) => <label key={file.path} className="mb-2 flex items-start gap-2 break-all">
          <input type="checkbox" disabled={file.conflict !== undefined} checked={fileSelection.includes(file.path)}
            onChange={(event) => setFileSelection((paths) => event.target.checked ? [...paths, file.path] : paths.filter((path) => path !== file.path))} />
          <span>{file.path} · {t(file.change === "remove" ? "session.rewind.removeFile" : "session.rewind.restoreFile")}
            {file.conflict && <span className="block text-xs text-muted-foreground">{file.conflict}</span>}</span>
        </label>)}
        <p className="text-xs text-muted-foreground">{t("session.rewind.filesProtected", { count: preview.recovery.filePreview.omitted })}</p>
      </fieldset>}
      {preview?.recovery && <div className="max-h-64 overflow-auto rounded border p-3 text-sm">
        <p className="whitespace-pre-wrap break-words">{preview.recovery.prompt.text || t("session.rewind.mediaOnly")}</p>
        <p className="mt-2 text-xs text-muted-foreground">{t("session.rewind.recoveredCount", {
          media: preview.recovery.prompt.attachments.length, followUps: preview.recovery.followUps.length,
          retained: preview.recovery.retainedQueueCount })}</p>
      </div>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <DialogFooter><Button variant="outline" disabled={busy} onClick={onClose}>{t("session.providerFork.cancel")}</Button>
        <Button disabled={busy || !available || preview?.version === undefined} onClick={() => void apply()}>
          {t(busy ? "session.rewind.preparing" : "session.rewind.confirm")}</Button></DialogFooter>
    </DialogContent>
  </Dialog>;
}
