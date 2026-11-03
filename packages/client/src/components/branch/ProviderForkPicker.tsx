import { type ReactNode, useRef, useState } from "react";
import { ProviderLabel } from "../ProviderIcon.js";
import { providerCan, type BranchSeed, type SessionEventMsg, type SessionSummary, type Vendor } from "@cadre/protocol";
import { useController, useSessionState, useStoreApi } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { openDraftPane } from "../../workbench/openDraft.js";
import { FORK_DRAFT_PREFIX } from "../../store/forkDrafts.js";
import { COMPOSER_PILL } from "../composer-chrome.js";
import { DRAFT_VENDORS } from "../draft/draftSpawn.js";
import { vendorSelectable } from "../draft/vendorSelectable.js";
import { useMachineProviders } from "../useEndpointModels.js";
import { joinHistory } from "../transcript/joinHistory.js";
import { lifecycleKnown, sessionActivity } from "../transcript/activity.js";
import { Button } from "../ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.js";

export interface ProviderForkControls {
  available: boolean;
  options: readonly { vendor: Vendor; disabled: boolean }[];
  select: (vendor: Vendor) => void;
}

export function ProviderForkPicker({ sessionId, writable = true, children }: {
  sessionId: string;
  writable?: boolean;
  children?: (controls: ProviderForkControls) => ReactNode;
}) {
  const t = useT();
  const controller = useController();
  const store = useStoreApi();
  const source = useSessionState((s) => s.sessions.get(sessionId));
  const live = useSessionState((s) => s.transcripts.get(sessionId));
  const machine = useSessionState((s) => source === undefined ? undefined : s.machines.get(source.machineId));
  const access = useSessionState((s) => source === undefined ? undefined : s.machineAccess.get(source.machineId));
  // Reading configuration is safe for a virtual fork. Probing launches the destination CLI.
  const providers = useMachineProviders(source?.machineId ?? "", source !== undefined)?.providers;
  const [target, setTarget] = useState<Vendor>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const prepared = useRef<{ contextId: string; source: SessionSummary; events: readonly SessionEventMsg[];
    result: Promise<{ seed: BranchSeed } | { error: string }> } | undefined>(undefined);
  const available = writable && source !== undefined && providerCan(source.vendor, "branching") && machine?.online !== false
    && (source.state === "dead" || source.state === "occupied"
      || (live !== undefined && lifecycleKnown(live) && sessionActivity(live).kind === "idle"))
    && (access === undefined || access === "write");

  async function confirm() {
    if (!source || !target || busy) return;
    setBusy(true);
    setError(undefined);
    const state = store.getState();
    const snapshot = prepared.current;
    if (snapshot === undefined) { setBusy(false); return; }
    const { contextId, source: frozenSource, events } = snapshot;
    if (state.active.contextId !== contextId) {
      setError(t("session.providerFork.contextChanged"));
      setBusy(false);
      return;
    }
    const existing = Object.entries(state.forkDrafts).find(([, draft]) =>
      draft.contextId === contextId && draft.source.sessionId === sessionId && draft.vendor === target);
    if (existing !== undefined) {
      store.getState().setActiveDraft(existing[0]);
      await openDraftPane(existing[0]);
      setTarget(undefined);
      setBusy(false);
      return;
    }
    try {
      const result = await snapshot.result;
      if ("error" in result) throw new Error(result.error);
      const { seed } = result;
      if (store.getState().active.contextId !== contextId) throw new Error(t("session.providerFork.contextChanged"));
      const id = `${FORK_DRAFT_PREFIX}${crypto.randomUUID()}`;
      store.getState().setForkDraft(id, { contextId, source: frozenSource, vendor: target, seed, events: [...events], text: "" });
      store.getState().setActiveDraft(id);
      await openDraftPane(id);
      setTarget(undefined);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  const select = (next: Vendor) => {
    if (!available || !DRAFT_VENDORS.some((vendor) => vendor === next)
      || source === undefined || next === source.vendor || !vendorSelectable(machine, providers, next).selectable) return;
    const state = store.getState();
    const older = state.history.get(sessionId)?.events ?? [];
    const live = state.transcripts.get(sessionId) ?? [];
    const events = joinHistory(older, live);
    const prompt = [...events].reverse().find((event) => event.seq >= 0 && event.event.kind === "user_message");
    const at = prompt === undefined ? undefined : { seq: prompt.seq, side: "assistant" as const,
      space: live.includes(prompt) ? "live" as const : "history" as const };
    prepared.current = { contextId: state.active.contextId, source,
      events,
      result: controller.exportBranch({ sourceSessionId: sessionId, machineId: source.machineId, vendor: next, at, deferInput: true })
        .then((seed) => ({ seed }), (cause: unknown) => ({ error: cause instanceof Error ? cause.message : String(cause) })),
    };
    setTarget(next);
    setError(undefined);
  };
  const options = DRAFT_VENDORS.map((vendor) => ({ vendor,
    disabled: vendor !== source?.vendor && (!available || !vendorSelectable(machine, providers, vendor).selectable),
  }));

  return <>
    {children ? children({ available, options, select }) : <Select dropUp value={source?.vendor ?? ""} disabled={!available}
      onValueChange={(next) => select(next as Vendor)}>
      <SelectTrigger data-testid="composer-provider" aria-label={t("session.transcript.providerAria")} className={COMPOSER_PILL}>
        <span className="truncate"><SelectValue placeholder={t("session.transcript.providerPlaceholder")} /></span>
      </SelectTrigger>
      <SelectContent>{DRAFT_VENDORS.map((vendor) => <SelectItem key={vendor} value={vendor}
        disabled={vendor !== source?.vendor && !vendorSelectable(machine, providers, vendor).selectable}><ProviderLabel machineId={source?.machineId ?? ""} vendor={vendor} label={vendor} /></SelectItem>)}</SelectContent>
    </Select>}
    <Dialog open={target !== undefined} onOpenChange={(open) => { if (!open && !busy) setTarget(undefined); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("session.providerFork.title")}</DialogTitle>
          <DialogDescription>{t("session.providerFork.warning", { vendor: target ?? "" })}</DialogDescription>
        </DialogHeader>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={() => setTarget(undefined)}>{t("session.providerFork.cancel")}</Button>
          <Button disabled={busy} onClick={() => void confirm()}>{t(busy ? "session.providerFork.preparing" : "session.providerFork.confirm")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>;
}
