import { type ReactNode, useRef, useState } from "react";
import { ProviderLabel } from "../ProviderIcon.js";
import { providerCan, type Vendor } from "@cadre/protocol";
import { useController, useSessionState, useStoreApi } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { openDraftPane } from "../../workbench/openDraft.js";
import { FORK_DRAFT_PREFIX } from "../../store/forkDrafts.js";
import { COMPOSER_PILL } from "../composer-chrome.js";
import { DRAFT_VENDORS } from "../draft/draftSpawn.js";
import { vendorSelectable } from "../draft/vendorSelectable.js";
import { useMachineProviders } from "../useEndpointModels.js";


import { Button } from "../ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.js";

export interface ProviderForkControls {
  available: boolean;
  options: readonly { vendor: Vendor; disabled: boolean; description?: string }[];
  profiles?: readonly { id: string; name: string; baseUrl?: string; hasToken?: boolean }[];
  selectedProfileId?: string;
  select: (vendor: Vendor, model?: string) => void;
  selectProfile: (profileId: string) => void;
}

export function ProviderForkPicker({ sessionId, writable = true, children }: {
  sessionId: string;
  writable?: boolean;
  children?: (controls: ProviderForkControls) => ReactNode;
}) {
  const t = useT();

  const store = useStoreApi();
  const controller = useController();
  const source = useSessionState((s) => s.sessions.get(sessionId));

  const machine = useSessionState((s) => source === undefined ? undefined : s.machines.get(source.machineId));
  const access = useSessionState((s) => source === undefined ? undefined : s.machineAccess.get(source.machineId));
  // Reading configuration is safe for a virtual fork. Probing launches the destination CLI.
  const providers = useMachineProviders(source?.machineId ?? "", source !== undefined)?.providers;
  const [target, setTarget] = useState<Vendor>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const prepared = useRef<{ contextId: string; model?: string } | undefined>(undefined);
  const available = writable && source?.tracked === true && source.suspension === undefined
    && source.state !== "occupied" && providerCan(source.vendor, "branching") && machine?.online !== false
    && (access === undefined || access === "write");

  async function confirm() {
    if (!source || !target || busy || !prepared.current || !available) return;
    const state = store.getState();
    const { contextId, model } = prepared.current;
    if (state.active.contextId !== contextId) { setError(t("session.providerFork.contextChanged")); return; }
    setBusy(true);
    try {
      const existing = Object.entries(state.forkDrafts).find(([, draft]) => draft.contextId === contextId
        && draft.source.sessionId === sessionId && draft.vendor === target && draft.model === model && draft.liveSource === true);
      const id = existing?.[0] ?? `${FORK_DRAFT_PREFIX}${crypto.randomUUID()}`;
      if (!existing) store.getState().setForkDraft(id, { contextId, source, vendor: target, model, liveSource: true, events: [], text: "" });
      store.getState().setActiveDraft(id);
      await openDraftPane(id);
      setTarget(undefined);
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  }

  const select = (next: Vendor, model?: string) => {
    if (!available || !DRAFT_VENDORS.some((vendor) => vendor === next) || !source
      || next === source.vendor || !vendorSelectable(machine, providers, next).selectable) return;
    prepared.current = { contextId: store.getState().active.contextId, model };
    setTarget(next);
    setError(undefined);
  };
  const options = DRAFT_VENDORS.map((vendor) => ({ vendor,
    disabled: vendor !== source?.vendor && (!available || !vendorSelectable(machine, providers, vendor).selectable),
  }));
  // CLI-only placeholder connections created by Quick Setup are settings entries, not explicit
  // session credentials. Keep them out of the session switcher so selecting one cannot bypass a
  // managed native account while contributing no endpoint or token.
  const configured = providers?.find((provider) => provider.vendor === source?.vendor)?.profiles
    .filter((profile) => Boolean(profile.baseUrl?.trim()) || profile.hasToken) ?? [];
  const selectedValue = source?.profileId === undefined ? source?.vendor ?? "" : `profile:${source.profileId}`;
  const selectValue = (value: string) => {
    if (value.startsWith("profile:")) {
      const profileId = value.slice("profile:".length);
      if (source?.vendor !== undefined && profileId !== source.profileId && available) {
        // Same base vendor: ask the daemon to restart this session in place. No fork is created.
        controller.switchProvider?.(sessionId, profileId);
      }
      return;
    }
    select(value as Vendor);
  };
  const selectProfile = (profileId: string) => {
    if (source?.vendor !== undefined && profileId !== source.profileId && available) {
      // Same base vendor: ask the daemon to restart this session in place. No fork is created.
      controller.switchProvider?.(sessionId, profileId);
    }
  };

  return <>
    {children ? children({ available, options, profiles: configured, selectedProfileId: source?.profileId, select, selectProfile }) : <Select dropUp value={selectedValue} disabled={!available}
      onValueChange={selectValue}>
      <SelectTrigger data-testid="composer-provider" aria-label={t("session.transcript.providerAria")} className={COMPOSER_PILL}>
        <span className="truncate"><SelectValue placeholder={t("session.transcript.providerPlaceholder")} /></span>
      </SelectTrigger>
      <SelectContent>
        {configured.map((profile) => <SelectItem key={profile.id} value={`profile:${profile.id}`}>{profile.name}</SelectItem>)}
        {DRAFT_VENDORS.map((vendor) => <SelectItem key={vendor} value={vendor}
          disabled={vendor !== source?.vendor && !vendorSelectable(machine, providers, vendor).selectable}><ProviderLabel machineId={source?.machineId ?? ""} vendor={vendor} label={vendor} /></SelectItem>)}
      </SelectContent>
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
