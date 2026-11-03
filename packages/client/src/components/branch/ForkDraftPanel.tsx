import { useEffect, useRef, useState } from "react";
import { ArrowUp, Cpu, GitBranch, ExternalLink, X } from "lucide-react";
import { useController, useSessionState, useStoreApi } from "../../react/context.js";
import { BranchPendingError } from "../../store/controller.js";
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
  const sending = useRef(false);
  const targetSessionId = draft?.contextId === contextId ? draft.sessionId : undefined;
  const failure = useSessionState((s) => targetSessionId === undefined ? undefined : s.sendFailures.get(targetSessionId));
  useEffect(() => {
    const current = store.getState().forkDrafts[id];
    // SendFailure contains only this client's sends. Command failures have no draft; a message
    // failure must also restore the text submitted by this fork, not another pane's message.
    if (failure !== undefined && current?.submittedText !== undefined && failure.draft === current.submittedText) {
      store.getState().setForkDraft(id, { ...current, submittedText: undefined, error: failure.reason });
    }
  }, [failure, id, store]);
  useEffect(() => {
    if (targetSessionId === undefined) return;
    controller.attach(targetSessionId);
    return () => controller.detach(targetSessionId);
  }, [controller, targetSessionId]);
  if (!draft) return <p className="p-4 text-sm text-muted-foreground">{t("session.providerFork.missing")}</p>;
  const locked = busy || draft.submittedText !== undefined;
  const blocked = locked || (draft.requestId !== undefined && draft.sessionId === undefined)
    || draft.contextId !== contextId || connection !== "connected" || !draft.text.trim()
    || (draft.sessionId === undefined && selectedModel === undefined);
  async function send() {
    const current = store.getState().forkDrafts[id];
    if (!current || blocked || sending.current) return;
    sending.current = true;
    setBusy(true);
    try {
      if (current.sessionId !== undefined) {
        store.getState().setForkDraft(id, { ...current, submittedText: current.text, uncertain: undefined, error: undefined });
        controller.sendInput(current.sessionId, current.text);
      } else {
        const requestId = crypto.randomUUID();
        store.getState().setForkDraft(id, { ...current, requestId, submittedText: current.text, events: [...preview], error: undefined });
        const sessionId = await controller.branchSession({ sourceSessionId: current.source.sessionId,
          vendor: current.vendor, ...modelArgs(selectedModel), machineId: current.source.machineId,
          cwd: current.source.cwd, ...(current.liveSource === true ? { providerSwitch: true } : { seed: current.seed }),
          deferInput: true, requestId, focus: false });
        const remaining = store.getState().forkDrafts[id];
        if (remaining) store.getState().setForkDraft(id, { ...remaining, sessionId });
        if (store.getState().active.contextId !== current.contextId) {
          throw new Error(t("session.providerFork.contextChanged"));
        }
        controller.sendInput(sessionId, current.text);
      }
    } catch (cause) {
      const remaining = store.getState().forkDrafts[id];
      if (remaining) store.getState().setForkDraft(id, { ...remaining,
        requestId: cause instanceof BranchPendingError ? remaining.requestId : undefined,
        submittedText: cause instanceof BranchPendingError ? remaining.submittedText : undefined,
        error: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }
  return <section data-testid="provider-fork-draft" className="flex h-full min-h-0 flex-col">
    <div className="flex shrink-0 items-center gap-2 border-b px-4 py-2 text-sm">
      <GitBranch className="size-4 shrink-0" aria-hidden />
      <span className="min-w-0 flex-1 truncate">{t("session.providerFork.draftTitle", { vendor: draft.vendor })}</span>
      <Button variant="ghost" size="icon" aria-label={t("session.providerFork.cancel")} disabled={locked}
        onClick={() => {
          if (draft.requestId === undefined || draft.sessionId !== undefined) store.getState().setForkDraft(id, undefined);
          void closeDraftPane(id);
          controller.openSession(draft.source.sessionId);
        }}><X className="size-4" /></Button>
    </div>
    {/* Local: the reader is the only human, so the preview's turns are theirs ("You"), as in the chat. */}
    <TranscriptRuntimeProvider sessionId={draft.source.sessionId} events={preview} onlyHumanIsReader={localContext}>
      <TranscriptThread />
    </TranscriptRuntimeProvider>
    <div className="shrink-0 px-4 pb-3">
      <p role="note" className="mb-2 text-xs text-muted-foreground">{t(draft.sessionId === undefined ? "session.providerFork.virtual" : "session.providerFork.created")}</p>
      {draft.seed?.truncated && <p role="note" className="mb-2 text-xs text-muted-foreground">{t("session.providerFork.truncated")}</p>}
      {draft.error && <p role="alert" className="mb-2 text-sm text-destructive">{draft.error}</p>}
      {draft.uncertain && <p role="alert" className="mb-2 text-sm text-muted-foreground">{t("session.providerFork.uncertain")}</p>}
      {draft.sessionId !== undefined && <Button variant="ghost" size="sm" disabled={draft.contextId !== contextId}
        onClick={() => controller.openSession(draft.sessionId!)}><ExternalLink className="mr-2 size-4" />{t("session.providerFork.inspect")}</Button>}
      <div className={COMPOSER_CARD}>
        <Textarea aria-label={t("session.providerFork.message")} value={draft.text} disabled={locked}
          className="min-h-20 resize-none border-0 shadow-none focus-visible:ring-0"
          onChange={(event) => store.getState().setForkDraft(id, { ...draft, text: event.target.value })}
          onKeyDown={(event) => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void send(); } }} />
        <div className="flex flex-wrap items-center gap-2 px-2 pb-2">
          <span className="text-xs text-muted-foreground">{draft.vendor}</span>
          <Select dropUp value={selectedModel ?? ""} disabled={locked || draft.sessionId !== undefined}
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
