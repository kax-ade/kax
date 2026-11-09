import { useEffect, useRef, useState } from "react";
import { ArrowUp, Cpu, GitBranch, ExternalLink, X } from "lucide-react";
import { useController, useSessionState, useStoreApi } from "../../react/context.js";
import { stageRewindInput } from "./rewindAttachments.js";
import type { SessionRewindResultMsg } from "@cadre/protocol";
import { BranchPendingError } from "../../store/controller.js";
import { configWritesSettled, persistSettingsNow } from "../../store/store.js";
import { joinHistory } from "../transcript/joinHistory.js";
import { useT } from "../../i18n/index.js";
import { closeDraftPane } from "../../workbench/openDraft.js";
import { COMPOSER_CARD, COMPOSER_PILL, COMPOSER_PILL_ICON } from "../composer-chrome.js";
import { useAvailableModels } from "../useAvailableModels.js";
import { resolveModel, modelArgs } from "../draft/draftSpawn.js";
import { TranscriptRuntimeProvider, TranscriptThread } from "../transcript/Transcript.js";
import { Button } from "../ui/button.js";
import { Textarea } from "../ui/textarea.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.js";
import { Tooltip } from "../ui/tooltip.js";

export function ForkDraftPanel({ id }: { id: string }) {
  const t = useT();
  const controller = useController();
  const store = useStoreApi();
  const draft = useSessionState((s) => s.forkDrafts[id]);
  const contextId = useSessionState((s) => s.active.contextId);
  const sourceId = draft?.contextId === contextId && draft.liveSource === true && draft.requestId === undefined ? draft.source.sessionId : undefined;
  const sourceLive = useSessionState((s) => sourceId === undefined ? undefined : s.transcripts.get(sourceId));
  const sourceHistory = useSessionState((s) => sourceId === undefined ? undefined : s.history.get(sourceId)?.events);
  const preview = sourceId === undefined ? draft?.events ?? [] : joinHistory(sourceHistory ?? [], sourceLive ?? []);
  useEffect(() => {
    if (sourceId === undefined) return;
    controller.attach(sourceId);
    return () => controller.detach(sourceId);
  }, [controller, sourceId]);
  const localContext = useSessionState((s) => s.contexts.get(s.active.contextId)?.kind === "local");
  const connection = useSessionState((s) => s.connection);
  const models = useAvailableModels(draft?.source.machineId ?? "", draft?.vendor);
  const selectedModel = resolveModel(draft?.model, models);
  const [busy, setBusy] = useState(false);
  const [recovering, setRecovering] = useState(false);
  const sending = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [restoreTick, setRestoreTick] = useState(0);
  const restoring = useRef<{ key: string; promise: Promise<SessionRewindResultMsg> } | undefined>(undefined);
  const recoveryId = draft?.rewind?.requestId;
  const confirmationKey = JSON.stringify([contextId, id, recoveryId]);
  const [confirmedRecovery, setConfirmedRecovery] = useState<string>();
  const needsRecovery = draft?.rewind !== undefined && draft.rewind.recovery === undefined;
  const needsConfirmation = draft?.rewind?.applyPending === false && confirmedRecovery !== confirmationKey;
  useEffect(() => {
    if (!needsRecovery || needsConfirmation || draft?.contextId !== contextId || connection !== "connected" || !draft.rewind) {
      setRecovering(false);
      return;
    }
    let active = true;
    const frozen = draft.rewind;
    const key = `${contextId}:${frozen.requestId}:${restoreTick}`;
    if (restoring.current?.key !== key) restoring.current = { key, promise: (async () => {
      persistSettingsNow(store);
      if (!await configWritesSettled()) throw new Error(t("session.rewind.saveFailed"));
      if (!mounted.current || store.getState().active.contextId !== contextId || store.getState().connection !== "connected"
        || (store.getState().machineAccess.get(draft.source.machineId) !== undefined && store.getState().machineAccess.get(draft.source.machineId) !== "write")
        || store.getState().forkDrafts[id]?.rewind?.requestId !== frozen.requestId) {
        throw new Error(t("session.rewind.unavailable"));
      }
      return controller.rewindSession({ sessionId: draft.source.sessionId, machineId: draft.source.machineId,
        requestId: frozen.requestId, action: "apply", at: frozen.at, expectedVersion: frozen.version, fileSelection: frozen.fileSelection });
    })() };
    setRecovering(true);
    void restoring.current.promise.then((result) => {
      if (!active) return;
      if (result.outcome !== "applied" || !result.recovery) throw new Error(result.error ?? t("session.rewind.unavailable"));
      const current = store.getState().forkDrafts[id];
      setRecovering(false);
      if (current?.rewind) store.getState().setForkDraft(id, { ...current, seed: result.recovery.seed, error: undefined,
        ...(current.rewind.acceptedInput ? { text: result.recovery.followUps[current.rewind.inputIndex]?.text ?? "",
          submittedText: undefined, uncertain: undefined, clientMsgId: undefined } : {}),
        rewind: { ...current.rewind, applyPending: undefined, acceptedInput: undefined,
          inputIndex: current.rewind.inputIndex + (current.rewind.acceptedInput ? 1 : 0), recovery: result.recovery } });
    }).catch((cause: unknown) => {
      const current = store.getState().forkDrafts[id];
      if (active && current) store.getState().setForkDraft(id, { ...current, error: cause instanceof Error ? cause.message : String(cause) });
    }).finally(() => { if (active) setRecovering(false); });
    return () => { active = false; };
  }, [contextId, connection, controller, id, needsRecovery, needsConfirmation, recoveryId, restoreTick, store, t, draft?.contextId, draft?.rewind, draft?.source.sessionId, draft?.source.machineId]);
  const targetSessionId = draft?.contextId === contextId ? draft.sessionId : undefined;
  const failure = useSessionState((s) => targetSessionId === undefined ? undefined : s.sendFailures.get(targetSessionId));
  useEffect(() => {
    const current = store.getState().forkDrafts[id];
    // Recovered inputs must retain their pending marker for another pane's same-text failure.
    if (failure !== undefined && current?.submittedText !== undefined && failure.draft === current.submittedText
      && (current.rewind === undefined || (current.clientMsgId !== undefined && failure.clientMsgId === current.clientMsgId))) {
      store.getState().setForkDraft(id, { ...current, submittedText: undefined, error: failure.reason });
    }
  }, [failure, id, store]);
  useEffect(() => {
    if (targetSessionId === undefined) return;
    controller.attach(targetSessionId);
    return () => controller.detach(targetSessionId);
  }, [controller, targetSessionId]);
  if (!draft) return <p className="p-4 text-sm text-muted-foreground">{t("session.providerFork.missing")}</p>;
  const locked = busy || (needsRecovery && recovering) || draft.submittedText !== undefined;
  const recoveredInput = draft.rewind?.inputIndex === 0 ? draft.rewind.recovery?.prompt
    : draft.rewind?.recovery?.followUps[draft.rewind.inputIndex - 1];
  const completed = draft.rewind?.recovery !== undefined && draft.rewind.inputIndex > draft.rewind.recovery.followUps.length;
  const uncertainInput = draft.rewind !== undefined && draft.uncertain === true && draft.sessionId !== undefined;
  const blocked = locked || needsRecovery || completed || uncertainInput || (draft.rewind === undefined && draft.requestId !== undefined && draft.sessionId === undefined)
    || draft.contextId !== contextId || connection !== "connected" || (!draft.text.trim() && !recoveredInput?.attachments.length)
    || (draft.rewind === undefined && draft.sessionId === undefined && selectedModel === undefined);
  async function send() {
    const current = store.getState().forkDrafts[id];
    if (!current || blocked || sending.current) return;
    sending.current = true;
    setBusy(true);
    let inputDispatched = false;
    try {
      let sessionId = current.sessionId;
      if (sessionId === undefined) {
        const requestId = current.requestId ?? crypto.randomUUID();
        store.getState().setForkDraft(id, { ...current, requestId, submittedText: current.text, events: [...preview], error: undefined });
        sessionId = await controller.branchSession({ sourceSessionId: current.source.sessionId,
          vendor: current.vendor, ...(current.rewind ? { model: current.source.model, rewindRequestId: current.rewind.requestId } : modelArgs(selectedModel)),
          machineId: current.source.machineId, cwd: current.source.cwd,
          ...(current.rewind ? {} : current.liveSource === true ? { providerSwitch: true } : { seed: current.seed }),
          deferInput: true, requestId, focus: false });
        const remaining = store.getState().forkDrafts[id];
        if (remaining) store.getState().setForkDraft(id, { ...remaining, sessionId });
      }
      if (store.getState().active.contextId !== current.contextId) throw new Error(t("session.providerFork.contextChanged"));
      const input = current.rewind?.inputIndex === 0 ? current.rewind.recovery?.prompt
        : current.rewind?.recovery?.followUps[current.rewind.inputIndex - 1];
      const text = input === undefined ? current.text : await stageRewindInput(input, current.text, {
        machineId: current.source.machineId, cwd: current.source.cwd,
        pathStyle: store.getState().machines.get(current.source.machineId)?.pathStyle,
        makeDir: (machineId, path) => controller.makeDir(machineId, path),
        writeFile: (machineId, path, bytes, options) => controller.writeFile(machineId, path, bytes, options),
      });
      if (store.getState().active.contextId !== current.contextId) throw new Error(t("session.providerFork.contextChanged"));
      const remaining = store.getState().forkDrafts[id];
      if (!remaining) return;
      if (current.rewind && (remaining.rewind?.requestId !== current.rewind.requestId
        || remaining.rewind.inputIndex !== current.rewind.inputIndex)) return;
      store.getState().setForkDraft(id, { ...remaining, submittedText: text, uncertain: undefined, error: undefined });
      if (current.rewind) {
        // A persisted target and pending text require reconciliation after a crash, before retry.
        if (!await configWritesSettled()) throw new Error(t("session.rewind.saveFailed"));
        const saved = store.getState().forkDrafts[id];
        if (saved?.rewind?.requestId === current.rewind.requestId && saved.rewind.inputIndex !== current.rewind.inputIndex) return;
        if (!mounted.current || store.getState().active.contextId !== current.contextId || store.getState().connection !== "connected"
          || saved?.sessionId !== sessionId || saved.submittedText !== text || saved.rewind?.inputIndex !== current.rewind.inputIndex) {
          throw new Error(t("session.rewind.unavailable"));
        }
      }
      inputDispatched = true;
      if (input) controller.sendInput(sessionId, text, [], undefined, input);
      else controller.sendInput(sessionId, text);
    } catch (cause) {
      const remaining = store.getState().forkDrafts[id];
      if (remaining) store.getState().setForkDraft(id, { ...remaining,
        requestId: cause instanceof BranchPendingError ? remaining.requestId : undefined,
        submittedText: cause instanceof BranchPendingError && !remaining.rewind ? remaining.submittedText : undefined,
        uncertain: cause instanceof BranchPendingError || (current.rewind && inputDispatched) ? true
          : current.rewind ? undefined : remaining.uncertain,
        error: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }
  async function discard() {
    if (!draft || locked || draft.contextId !== contextId) return;
    setBusy(true);
    try {
      if (draft.rewind) {
        const result = await controller.rewindSession({ sessionId: draft.source.sessionId, machineId: draft.source.machineId, requestId: draft.rewind.requestId,
          at: draft.rewind.at, action: "discard" });
        if (result.outcome !== "discarded") throw new Error(result.error ?? t("session.rewind.unavailable"));
      }
      const current = store.getState().forkDrafts[id];
      if (!mounted.current || store.getState().active.contextId !== contextId || current?.contextId !== draft.contextId
        || current?.rewind?.requestId !== draft.rewind?.requestId || current?.requestId !== draft.requestId) return;
      if (draft.rewind || draft.requestId === undefined || draft.sessionId !== undefined) store.getState().setForkDraft(id, undefined);
      await closeDraftPane(id);
      if (mounted.current && store.getState().active.contextId === contextId && store.getState().forkDrafts[id] === undefined) controller.openSession(draft.sessionId ?? draft.source.sessionId);
    } catch (cause) {
      const current = store.getState().forkDrafts[id];
      if (mounted.current && store.getState().active.contextId === contextId && current?.contextId === draft.contextId
        && current?.rewind?.requestId === draft.rewind?.requestId && current?.requestId === draft.requestId) {
        store.getState().setForkDraft(id, { ...current, error: cause instanceof Error ? cause.message : String(cause) });
      }
    } finally { setBusy(false); }
  }
  return <section data-testid="provider-fork-draft" className="flex h-full min-h-0 flex-col">
    <div className="flex shrink-0 items-center gap-2 border-b px-4 py-2 text-sm">
      <GitBranch className="size-4 shrink-0" aria-hidden />
      <span className="min-w-0 flex-1 truncate">{draft.rewind ? t("session.rewind.draftTitle") : t("session.providerFork.draftTitle", { vendor: draft.vendor })}</span>
      <Button variant="ghost" size="icon" aria-label={t(draft.rewind ? "session.rewind.discard" : "session.providerFork.cancel")} disabled={locked}
        onClick={() => void discard()}><X className="size-4" /></Button>
    </div>
    {/* Local: the reader is the only human, so the preview's turns are theirs ("You"), as in the chat. */}
    {draft.rewind ? <div className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words p-4 text-sm text-muted-foreground" data-testid="rewind-context">
      {draft.seed?.text || t("session.rewind.loading")}
    </div> : <TranscriptRuntimeProvider sessionId={draft.source.sessionId} events={preview} onlyHumanIsReader={localContext}>
      <TranscriptThread />
    </TranscriptRuntimeProvider>}
    <div className="shrink-0 px-4 pb-3">
      <p role="note" className="mb-2 text-xs text-muted-foreground">{draft.rewind ? (needsRecovery ? t("session.rewind.filesUncertain") : draft.rewind.recovery?.restoredFiles?.length ? t("session.rewind.filesRestored", { count: draft.rewind.recovery.restoredFiles.length }) : t("session.rewind.filesKept")) : t(draft.sessionId === undefined ? "session.providerFork.virtual" : "session.providerFork.created")}</p>
      {draft.rewind && <p role="note" className="mb-2 text-xs text-muted-foreground">{t(completed ? "session.rewind.completed" : "session.rewind.unsent")}</p>}
      {recoveredInput && <div className="mb-2 text-xs text-muted-foreground">
        <p>{t("session.rewind.attribution", { name: recoveredInput.name ?? recoveredInput.userId ?? "", media: recoveredInput.attachments.length })}</p>
        {recoveredInput.attachments.map((attachment, index) => <span key={index} className="mr-2 inline-block rounded border px-2 py-1">{attachment.name ?? attachment.mediaType}</span>)}
      </div>}
      {draft.rewind?.recovery && <details className="mb-2 text-xs text-muted-foreground"><summary>{t("session.rewind.followUps", { count: draft.rewind.recovery.followUps.length })}</summary>
        {draft.rewind.recovery.followUps.map((input, index) => <p key={index} className="mt-1 whitespace-pre-wrap break-words">{index + 1}. {input.text || t("session.rewind.mediaOnly")}{input.name ? ` — ${input.name}` : ""}</p>)}
        <p>{t("session.rewind.retained", { count: draft.rewind.recovery.retainedQueueCount })}</p>
      </details>}
      {needsRecovery && !recovering && !busy && <Button variant="outline" size="sm" onClick={() => { setConfirmedRecovery(confirmationKey); setRestoreTick((value) => value + 1); }}>{t(needsConfirmation ? "session.rewind.confirm" : "session.rewind.retry")}</Button>}
      {uncertainInput && !needsRecovery && !busy && draft.contextId === contextId && connection === "connected" && <div className="mb-2 flex flex-wrap gap-2">
        <p className="w-full text-xs text-muted-foreground">{t("session.rewind.reconcile")}</p>
        <Button variant="outline" size="sm" onClick={() => {
          const next = draft.rewind!.recovery!.followUps[draft.rewind!.inputIndex];
          store.getState().setForkDraft(id, { ...draft, text: next?.text ?? "", uncertain: undefined, submittedText: undefined, clientMsgId: undefined,
            rewind: { ...draft.rewind!, inputIndex: draft.rewind!.inputIndex + 1 } });
        }}>{t("session.rewind.markDelivered")}</Button>
        <Button variant="outline" size="sm" onClick={() => store.getState().setForkDraft(id, { ...draft, uncertain: undefined, submittedText: undefined })}>
          {t("session.rewind.prepareResend")}</Button>
      </div>}
      {completed && <Button variant="outline" size="sm" onClick={() => void discard()}>{t("session.rewind.finish")}</Button>}
      {draft.seed?.truncated && <p role="note" className="mb-2 text-xs text-muted-foreground">{t("session.providerFork.truncated")}</p>}
      {draft.error && <p role="alert" className="mb-2 text-sm text-destructive">{draft.error}</p>}
      {draft.uncertain && <p role="alert" className="mb-2 text-sm text-muted-foreground">{t("session.providerFork.uncertain")}</p>}
      {draft.sessionId !== undefined && <Button variant="ghost" size="sm" disabled={draft.contextId !== contextId}
        onClick={() => controller.openSession(draft.sessionId!)}><ExternalLink className="mr-2 size-4" />{t("session.providerFork.inspect")}</Button>}
      <div className={COMPOSER_CARD}>
        <Textarea aria-label={t("session.providerFork.message")} value={draft.text} disabled={locked || needsRecovery || completed}
          className="min-h-20 resize-none border-0 shadow-none focus-visible:ring-0"
          onChange={(event) => store.getState().setForkDraft(id, { ...draft, text: event.target.value })}
          onKeyDown={(event) => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void send(); } }} />
        <div className="flex flex-wrap items-center gap-2 px-2 pb-2">
          <span className="text-xs text-muted-foreground">{draft.vendor}</span>
          <Select dropUp value={selectedModel ?? ""} disabled={locked || draft.rewind !== undefined || draft.sessionId !== undefined}
            onValueChange={(model) => store.getState().setForkDraft(id, { ...draft, model })}>
            <SelectTrigger className={COMPOSER_PILL} aria-label={t("session.transcript.modelAria")}><Cpu className={COMPOSER_PILL_ICON} /><SelectValue /></SelectTrigger>
            <SelectContent>{models.map((model) => <SelectItem key={model.id} value={model.id}>{model.label}</SelectItem>)}</SelectContent>
          </Select>
          <Tooltip label={t("session.providerFork.send")} anchorClassName="ml-auto"><Button size="icon" disabled={blocked} aria-label={t("session.providerFork.send")} onClick={() => void send()}><ArrowUp className="size-4" /></Button></Tooltip>
        </div>
      </div>
    </div>
  </section>;
}
