import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ArrowLeft, ArrowRight, CircleAlert, Check, RefreshCw, ShieldCheck, Trash2, X } from "lucide-react";
import type { Vendor } from "@cadre/protocol";
import { AppProvider, useController, useSessionState, useStoreApi } from "../../react/context.js";
import { useT, type MessageKey } from "../../i18n/index.js";
import { Dialog, DialogContent, DialogTitle } from "../ui/dialog.js";
import { Button } from "../ui/button.js";
import { Tooltip } from "../ui/tooltip.js";
import { Item, ItemGroup } from "../ui/item.js";
import { Stepper, StepperNav, StepperItem, StepperTrigger } from "../ui/stepper.js";
import { AppearanceSettings } from "../settings/AppearanceSettings.js";
import { EngineSettings } from "../settings/EngineSettings.js";
import { NodeRuntimeSettings } from "../settings/NodeRuntimeSettings.js";
import { nodeRuntimeReady } from "../settings/nodeSource.js";
import { ProvidersSection } from "../machine/ProvidersSection.js";
import { ImportStatus, useLocalImport } from "../workspacePages/StartActions.js";
import { SessionImport } from "./SessionImport.js";
import { useSetupMachine } from "./useSetupMachine.js";
import { scopedSetupController } from "./scopedController.js";
import { initialQuickSetupPage, quickSetupPages, type QuickSetupPage, type QuickSetupTarget } from "../../store/quickSetup.js";
import { versionFor } from "../../store/controller.js";
import { SETUP_VENDORS, agentStatus } from "../home/setupSteps.js";
import { vendorSelectable } from "../draft/vendorSelectable.js";
import { VENDOR_LABELS } from "../machine/sections.js";
import { MachineProviderIcon, ProviderLabel } from "../ProviderIcon.js";
import { PAGE_TITLE } from "../ui/typography.js";
import { ExperimentalBadge } from "../ExperimentalBadge.js";
import { LeftControlsHost } from "../chrome/LeftControlsHost.js";
import { WindowControls } from "../chrome/WindowControls.js";
import { useWindowChrome } from "../../platform/windowChrome.js";
import { usePlatform } from "../../platform/context.js";
import type { SandboxStatus } from "../../platform/localDaemon.js";

const TITLES: Record<QuickSetupPage, MessageKey> = {
  appearance: "settings.quickSetup.appearance",
  engine: "settings.quickSetup.engine", node: "settings.quickSetup.node", agent: "settings.quickSetup.agent",
  import: "settings.quickSetup.import",
};
const LEADS: Record<QuickSetupPage, MessageKey> = {
  appearance: "settings.quickSetup.appearanceLead",
  engine: "settings.quickSetup.engineLead", node: "settings.quickSetup.nodeLead", agent: "settings.quickSetup.agentLead",
  import: "settings.quickSetup.importLead",
};

export function QuickSetupHost({ target, ready = true, onExit }: { target: QuickSetupTarget; ready?: boolean; onExit: (chat?: { machineId: string; vendor: Vendor; path?: string }) => Promise<void> }) {
  const source = useController();
  const store = useStoreApi();
  const t = useT();
  const translation = useRef(t);
  translation.current = t;
  const gate = useMemo(() => scopedSetupController(source, store, () => translation.current("settings.quickSetup.stale")), [source, store]);
  const controller = useSyncExternalStore(gate.subscribe, gate.getController);
  return <AppProvider value={{ store, controller }}>
    <QuickSetupFlow target={target} ready={ready} gate={gate} onExit={onExit} />
  </AppProvider>;
}

function QuickSetupFlow({ target, ready, gate, onExit }: {
  target: QuickSetupTarget;
  ready: boolean;
  gate: ReturnType<typeof scopedSetupController>;
  onExit: (chat?: { machineId: string; vendor: Vendor; path?: string }) => Promise<void>;
}) {
  const t = useT();
  const controller = useController();
  const chrome = useWindowChrome();
  const store = useStoreApi();
  const platform = usePlatform();
  const state = useSetupMachine(true, { node: target !== "import", providers: target === "full" || target === "agent" });
  const progress = useSessionState((s) => s.quickSetup);
  const existingDraft = useSessionState((s) => state.machineId !== undefined && s.drafts[state.machineId] !== undefined);
  const [vendor, setVendor] = useState<Vendor>(progress.vendor ?? "claude");
  const chosen = useRef(progress.vendor !== undefined);
  const [page, setPage] = useState<QuickSetupPage>(target === "full" ? "appearance" : "engine");
  const [selectedPage, setSelectedPage] = useState(false);
  const mutationBusy = useSyncExternalStore(gate.subscribe, gate.busy);
  const initialized = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const activeStep = useRef<HTMLButtonElement>(null);
  const [closing, setClosing] = useState(false);
  const exitStarted = useRef(false);
  const [error, setError] = useState<string>();
  const importer = useLocalImport();
  const [importVisited, setImportVisited] = useState(false);
  const [sandboxStatus, setSandboxStatus] = useState<SandboxStatus>();
  const [sandboxBusy, setSandboxBusy] = useState(false);
  const [sandboxRemoving, setSandboxRemoving] = useState(false);
  const [confirmSandboxRemoval, setConfirmSandboxRemoval] = useState(false);
  const [sandboxError, setSandboxError] = useState<string>();
  const [probing, setProbing] = useState(false);
  const probed = useRef(new Set<Vendor>());
  const defaultProfilesInitialized = useRef(false);
  const setupMachineId = state.machineId;
  const setupProviders = state.providers;
  const refreshSetup = state.refresh;
  const setupConnected = state.connected;
  const writeMachineProviders = controller.writeMachineProviders;
  const agent = agentStatus(vendor, state.machine, state.providers);
  const launchable = state.machine?.capabilities?.includes(vendor) === true;
  const configured = ["configured", "verified", "broken"].includes(agent.state);
  const done = useMemo<Record<QuickSetupPage, boolean>>(() => ({
    appearance: true,
    engine: state.connected, node: nodeRuntimeReady(state.node), agent: launchable && configured,
    import: true,
  }), [configured, launchable, state.connected, state.node]);
  const pages = quickSetupPages(target);
  const allDone = pages.every((p) => done[p]);
  const index = pages.indexOf(page);
  const lastPage = index === pages.length - 1;
  const missingPrerequisite = pages.slice(0, index).find((p) => !done[p]);
  const runtimeError = page === "node" && state.node !== undefined && !done.node
    ? state.node.configured?.error || state.node.systemError || t("settings.connection.nodeNotFound") : undefined;
  const windows = typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);
  const refreshSandbox = useCallback(async () => {
    const daemon = platform.localDaemon;
    if (!windows || daemon?.sandbox === undefined) return;
    try {
      setSandboxError(undefined);
      setSandboxStatus(await daemon.sandbox());
    } catch (cause) {
      setSandboxError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [platform.localDaemon, windows]);

  useEffect(() => {
    if (page === "engine") void refreshSandbox();
  }, [page, refreshSandbox]);

  const setupSandbox = async () => {
    const daemon = platform.localDaemon;
    if (sandboxBusy || daemon?.setupSandbox === undefined) return;
    setSandboxBusy(true);
    setSandboxError(undefined);
    try {
      await daemon.setupSandbox();
      await refreshSandbox();
    } catch (cause) {
      setSandboxError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSandboxBusy(false);
    }
  };

  const uninstallSandbox = async () => {
    const daemon = platform.localDaemon;
    if (sandboxBusy || daemon?.uninstallSandbox === undefined) return;
    setSandboxBusy(true);
    setSandboxRemoving(true);
    setSandboxError(undefined);
    try {
      await daemon.uninstallSandbox();
      setSandboxStatus((status) => status ? { ...status, ready: false, reason: undefined } : status);
      setConfirmSandboxRemoval(false);
      await refreshSandbox();
    } catch (cause) {
      setSandboxError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSandboxBusy(false);
      setSandboxRemoving(false);
    }
  };

  useEffect(() => {
    if (!ready) return;
    const preferred = chosen.current ? vendor : state.agents.find((a) => ["configured", "verified", "broken"].includes(a.state))?.vendor
      ?? state.machine?.capabilities?.[0] ?? vendor;
    if (!chosen.current && state.providers !== undefined && state.machine?.capabilities !== undefined) {
      chosen.current = true;
      setVendor(preferred);
    }
    if (initialized.current) return;
    if (target === "full" && (progress.lastPage === undefined || progress.lastPage === "appearance")) {
      initialized.current = true;
      setSelectedPage(true);
      return;
    }
    if (!state.connected) { initialized.current = true; setPage("engine"); setSelectedPage(true); return; }
    if (!state.machine || !state.settled || ((target === "full" || target === "agent") && state.machine.capabilities === undefined)) return;
    chosen.current = true;
    setVendor(preferred);
    const selected = agentStatus(preferred, state.machine, state.providers);
    setPage(initialQuickSetupPage(target, { ...done, agent: state.machine.capabilities?.includes(preferred) === true && ["configured", "verified", "broken"].includes(selected.state) }, target === "full" ? progress.lastPage : undefined));
    initialized.current = true;
    setSelectedPage(true);
  }, [ready, vendor, state.agents, state.machine, state.providers, state.connected, state.settled, target, done, progress.lastPage]);

  useEffect(() => {
    if (defaultProfilesInitialized.current || !setupMachineId || !setupConnected || setupProviders === undefined
      || writeMachineProviders === undefined || (target !== "full" && target !== "agent")) return;
    defaultProfilesInitialized.current = true;
    void (async () => {
      try {
        const machineId = setupMachineId;
        let snapshot = await controller.readMachineProviders(machineId);
        for (const candidate of SETUP_VENDORS) {
          const provider = snapshot.providers.find((entry) => entry.vendor === candidate);
          if (provider?.profiles.length) continue;
          const id = `default-${candidate}`;
          snapshot = await writeMachineProviders.call(controller,
            machineId,
            candidate,
            {
              mode: provider?.mode ?? "cli",
              activeProfileId: id,
              profiles: [{ id, name: VENDOR_LABELS[candidate], models: [] }],
            },
            versionFor(snapshot.providerVersions, candidate),
          );
        }
        refreshSetup();
      } catch (cause) {
        defaultProfilesInitialized.current = false;
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    })();
  }, [controller, refreshSetup, setupConnected, setupMachineId, setupProviders, target, writeMachineProviders]);

  useEffect(() => { heading.current?.focus(); activeStep.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" }); }, [page]);
  useEffect(() => { if (page === "import") setImportVisited(true); }, [page]);
  useEffect(() => {
    if (!selectedPage || target !== "full") return;
    const current = store.getState().quickSetup;
    if (current.lastPage === page && current.vendor === vendor) return;
    store.getState().setQuickSetup({ ...current, lastPage: page, vendor });
  }, [page, selectedPage, store, target, vendor]);

  const testAgent = useCallback(async (force = false) => {
    if (!state.machineId || !state.connected || !nodeRuntimeReady(state.node) || probing) return;
    setProbing(true);
    setError(undefined);
    try { await controller.probeMachineProviders(state.machineId, { vendors: [vendor], force }); state.refresh(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setProbing(false); }
  }, [controller, probing, state, vendor]);
  useEffect(() => {
    if (closing || probing || page !== "agent" || !state.connected || !done.node || !launchable || !configured || probed.current.has(vendor)) return;
    probed.current.add(vendor);
    void testAgent();
  }, [closing, configured, done.node, launchable, page, probing, state.connected, testAgent, vendor]);

  const exit = async (complete = false, chat = false) => {
    if (exitStarted.current || sandboxBusy) return;
    exitStarted.current = true;
    setClosing(true);
    setError(undefined);
    let checked: [Awaited<ReturnType<typeof controller.readMachineNode>> | undefined, Awaited<ReturnType<typeof controller.readMachineProviders>> | undefined] = [undefined, undefined];
    if (complete) {
      try {
        await gate.drainMutations();
        if (!state.machineId) throw new Error(t("settings.quickSetup.stale"));
        checked = await Promise.all([
          pages.includes("node") ? controller.readMachineNode(state.machineId) : undefined,
          pages.includes("agent") ? controller.readMachineProviders(state.machineId) : undefined,
        ]);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
        gate.resumeMutations();
        exitStarted.current = false;
        setClosing(false);
        return;
      }
    }
    const s = store.getState();
    const machine = state.machineId ? s.machines.get(state.machineId) : undefined;
    const status = agentStatus(vendor, machine, checked[1]?.providers);
    const finalDone: Record<QuickSetupPage, boolean> = {
      appearance: true,
      engine: s.active.contextId === "local" && s.connection === "connected",
      node: nodeRuntimeReady(checked[0]?.resolution),
      agent: machine?.capabilities?.includes(vendor) === true && checked[1] !== undefined && ["configured", "verified", "broken"].includes(status.state),
      import: true,
    };
    const finished = complete && pages.every((p) => finalDone[p]);
    const chatReady = chat && finished && vendorSelectable(machine, checked[1]?.providers, vendor).selectable;
    if (complete && (!finished || (chat && !chatReady))) {
      setError(t("settings.quickSetup.completionChanged"));
      state.refresh();
      gate.resumeMutations();
      exitStarted.current = false;
      setClosing(false);
      return;
    }
    await gate.close();
    if (complete && gate.getController() !== controller) {
      setError(t("settings.quickSetup.completionChanged"));
      state.refresh();
      gate.resumeMutations();
      exitStarted.current = false;
      setClosing(false);
      return;
    }
    const current = store.getState().quickSetup;
    if (target === "full") {
      if (finished) store.getState().setQuickSetup({ ...current, state: "completed" });
      else if (["pending", "deferred"].includes(current.state)) store.getState().setQuickSetup({ ...current, state: "deferred" });
    }
    await onExit(chat && chatReady && state.machineId
      ? { machineId: state.machineId, vendor, path: [...store.getState().projects.values()].find((project) => project.machineId === state.machineId)?.path } : undefined);
  };
  const navigate = (next: QuickSetupPage) => { if (sandboxBusy) return; initialized.current = true; setSelectedPage(true); setPage(next); setError(undefined); };
  const canChat = allDone && launchable && vendorSelectable(state.machine, state.providers, vendor).selectable;

  return <Dialog open onOpenChange={(open) => { if (!open) void exit(); }}>
    <DialogContent showCloseButton={false} aria-describedby={undefined} onOpenAutoFocus={(event) => { event.preventDefault(); heading.current?.focus(); }} onCloseAutoFocus={(event) => event.preventDefault()}
      onPointerDownOutside={(event) => event.preventDefault()}
      onKeyDown={(event) => { if (event.ctrlKey || event.metaKey || event.altKey || /^F\d+$/.test(event.key)) event.stopPropagation(); }}
      className="quick-setup-shell inset-0 left-0 top-0 z-50 flex h-[100dvh] max-h-none w-screen max-w-none translate-x-0 translate-y-0 flex-col gap-0 rounded-none bg-background p-0 shadow-none sm:rounded-none animate-none">
      <DialogTitle className="sr-only">{t("settings.quickSetup.full")}</DialogTitle>
      <div data-tauri-drag-region className="setup-toolbar flex shrink-0 items-center border-b border-divider bg-card">
        <div className={`flex h-10 shrink-0 items-stretch ${chrome.native ? "" : "self-start"}`}><LeftControlsHost /></div>
        <span className="mx-10 hidden shrink-0 whitespace-nowrap text-sm font-semibold sm:block" data-tauri-drag-region>{t("settings.quickSetup.heading")}</span>
        <Stepper value={index + 1} onValueChange={(value) => { const next = pages[value - 1]; if (next) navigate(next); }} className="min-w-0 flex-1">
        <StepperNav className="setup-steps scrollbar-monaco overflow-x-auto" aria-label={t("settings.quickSetup.title")}>
        {pages.map((p, i) => <StepperItem key={p} step={i + 1} completed={done[p]} disabled={closing || sandboxBusy || pages.slice(0, i).some((before) => !done[before])} className="shrink-0">
          <StepperTrigger ref={page === p ? activeStep : undefined}
          aria-label={t(TITLES[p])} className="whitespace-nowrap">
          {done[p] && (p !== "import" || page === "import" || progress.state === "completed") ? <Check className="size-3.5 shrink-0 text-ok" aria-hidden /> : <span className="w-3.5 shrink-0 text-center text-muted-foreground" aria-hidden>{i + 1}</span>}
          <span>{t(TITLES[p])}</span>
        </StepperTrigger></StepperItem>)}
        </StepperNav></Stepper>
        <Button variant="ghost" size="icon" className="mx-4 my-3 shrink-0" aria-label={t("settings.quickSetup.later")} disabled={closing || sandboxBusy} onClick={() => void exit()}><X aria-hidden /></Button>
        <div className="flex h-10 shrink-0 items-stretch self-start"><WindowControls side="right" /></div>
      </div>
      <main className="scrollbar-monaco min-h-0 flex-1 overflow-y-auto">
        <div className="setup-page-content mx-auto flex w-full max-w-5xl flex-col gap-6 px-6 py-8 sm:px-10 sm:py-10">
          <div className="space-y-1"><h1 ref={heading} tabIndex={-1} className={`${PAGE_TITLE} outline-none`}>{t(TITLES[page])}</h1><p className="text-xs text-muted-foreground">{t(LEADS[page], { vendor: VENDOR_LABELS[vendor] })}</p></div>
          {missingPrerequisite && page !== "engine" ? <div role="status" className="flex flex-wrap items-center gap-3 text-sm text-warn">{t("settings.quickSetup.prerequisite")}<Button variant="outline" onClick={() => navigate(missingPrerequisite)}>{t(TITLES[missingPrerequisite])}</Button></div> : null}
          {state.error || error ? <div role="alert" className="space-y-2 text-sm text-destructive [overflow-wrap:anywhere]"><p>{error ?? state.error}</p><Button variant="outline" onClick={state.refresh} disabled={closing}>{t("settings.quickSetup.refresh")}</Button></div> : null}
          <fieldset disabled={!ready || closing || missingPrerequisite !== undefined} className="min-w-0 space-y-4">
            {page === "appearance" ? <AppearanceSettings setupOnly /> : null}
            {page === "engine" ? <>
              <EngineSettings setup />
              {windows && platform.localDaemon?.sandbox !== undefined ? <div className="flex flex-wrap items-center gap-3 border border-divider p-4 text-sm">
                <ShieldCheck className="size-5 shrink-0 text-muted-foreground" aria-hidden />
                <div className="min-w-0 flex-1">
                  <p className="font-medium">{t("settings.quickSetup.sandbox")}</p>
                  <p className="mt-1 text-xs text-muted-foreground">{sandboxStatus?.ready ? t("settings.quickSetup.sandboxReady") : t("settings.quickSetup.sandboxNeedsSetup")}</p>
                  {sandboxStatus?.reason || sandboxError ? <p role="alert" className="mt-1 break-words text-xs text-destructive">{sandboxError ?? sandboxStatus?.reason}</p> : null}
                </div>
                {sandboxError ? <Tooltip label={t("settings.quickSetup.refresh")}><Button variant="ghost" size="icon" aria-label={t("settings.quickSetup.refresh")} disabled={sandboxBusy} onClick={() => void refreshSandbox()}><RefreshCw className="size-4" aria-hidden /></Button></Tooltip> : null}
                {!confirmSandboxRemoval ? <>
                  {!sandboxStatus?.ready ? <Button variant="outline" disabled={sandboxBusy} onClick={() => void setupSandbox()}>{sandboxBusy ? t("settings.quickSetup.sandboxSettingUp") : t("settings.quickSetup.sandboxSetup")}</Button> : null}
                  {sandboxStatus?.runtime && platform.localDaemon?.uninstallSandbox ? <Button variant="outline" disabled={sandboxBusy} onClick={() => setConfirmSandboxRemoval(true)}><Trash2 className="size-4" aria-hidden />{t("settings.quickSetup.sandboxUninstall")}</Button> : null}
                </> : <div className="w-full space-y-3">
                  <p>{t("settings.quickSetup.sandboxUninstallConfirm")}</p>
                  <div className="flex flex-wrap gap-2">
                    <Button variant="outline" disabled={sandboxBusy} onClick={() => setConfirmSandboxRemoval(false)}>{t("settings.quickSetup.sandboxUninstallCancel")}</Button>
                    <Button variant="destructive" disabled={sandboxBusy} onClick={() => void uninstallSandbox()}><Trash2 className="size-4" aria-hidden />{sandboxRemoving ? t("settings.quickSetup.sandboxUninstalling") : t("settings.quickSetup.sandboxUninstall")}</Button>
                  </div>
                </div>}
              </div> : null}
            </> : null}
            {page === "node" && state.machineId && state.connected ? <NodeRuntimeSettings machineId={state.machineId} standalone /> : null}
            {page === "agent" ? <div className="grid min-w-0 gap-4 md:grid-cols-[176px_minmax(0,1fr)]"><div className="space-y-1"><ItemGroup role="radiogroup" aria-label={t(TITLES.agent)} className="gap-1">{SETUP_VENDORS.map((candidate) => {
              const available = state.machine?.capabilities?.includes(candidate);
              const provider = state.providers?.find((provider) => provider.vendor === candidate);
              const executable = provider?.executable;
              const authed = provider?.probe?.state === "pass";
              return <Item key={candidate} size="sm" asChild className={`cursor-pointer items-start gap-2 px-2 py-2 ${vendor === candidate ? "bg-accent" : "hover:bg-accent/50"}`}><label>
                <input className="mt-0.5" type="radio" name="setup-vendor" value={candidate} checked={candidate === vendor} onChange={() => { chosen.current = true; setVendor(candidate); }} />
                <MachineProviderIcon machineId={state.machineId ?? ""} vendor={candidate} />
<span className="min-w-0 flex-1"><span className="flex items-center gap-1 text-xs font-medium">{VENDOR_LABELS[candidate]}{authed ? <Check className="size-3.5 shrink-0 text-ok" aria-label={t("settings.quickSetup.authenticated")} /> : null}{candidate === "gemini" ? <ExperimentalBadge /> : null}</span><span className="mt-1 block text-xs text-muted-foreground">{t(authed ? "settings.quickSetup.authenticated" : available || executable?.path ? "settings.quickSetup.installed" : state.machine?.capabilities === undefined ? "settings.quickSetup.unknown" : "settings.quickSetup.missing")}{executable?.version ? ` · ${executable.version}` : ""}</span></span>
              </label></Item>;
            })}</ItemGroup>
              <Button variant="outline" onClick={() => { state.refresh(); void controller.connect().catch((cause: unknown) => setError(String(cause))); }}>{t("settings.quickSetup.refresh")}</Button>
            </div><div className="min-w-0 space-y-4 md:border-l md:border-divider md:pl-4">
              <h2 className="text-sm font-semibold"><ProviderLabel machineId={state.machineId ?? ""} vendor={vendor} /></h2>
              {state.machineId ? <ProvidersSection key={vendor} machineId={state.machineId} machineName={state.machine?.name ?? state.machineId} vendor={vendor} probePending={probing} /> : null}
            </div></div> : null}
            {importVisited ? <fieldset disabled={!state.connected || closing || importer.busy} hidden={page !== "import"} className="min-w-0 space-y-5">
              {target === "full" && agent.state === "broken" ? <p role="alert" className="break-words text-sm text-destructive">{agent.reason}</p> : null}
              <SessionImport importer={importer} />
            </fieldset> : null}
          </fieldset>
          <ImportStatus importer={importer} />
        </div>
      </main>
      <footer className="shrink-0 border-t border-divider">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center gap-2 px-6 py-4 sm:px-10">
          {index > 0 ? <Button variant="ghost" disabled={closing || sandboxBusy} onClick={() => navigate(pages[index - 1]!)}><ArrowLeft aria-hidden />{t("settings.quickSetup.back")}</Button> : null}
          <span className="min-w-0 flex-1 text-xs text-muted-foreground" role="status">{closing ? t("settings.quickSetup.closing") : !done[page] && !state.settled && !state.error && state.connected ? t("settings.quickSetup.checking") : ""}</span>
          {runtimeError !== undefined ? <span role="alert" aria-label={t("settings.quickSetup.runtimeError")} title={runtimeError} className="flex h-9 items-center gap-2 text-sm text-destructive"><CircleAlert className="size-4 shrink-0" aria-hidden />{t("settings.quickSetup.runtimeError")}</span>
            : lastPage ? <><Button variant="outline" disabled={!ready || closing || sandboxBusy || !allDone || mutationBusy || importer.busy} onClick={() => void exit(true)}>{t(target === "full" ? "settings.quickSetup.workspace" : "settings.quickSetup.finish")}</Button>{target === "full" && canChat ? <Button disabled={closing || sandboxBusy || mutationBusy || importer.busy} onClick={() => void exit(true, true)}>{t(existingDraft ? "settings.quickSetup.resumeDraft" : "workspace.home.newChat")}</Button> : null}</> : <Button disabled={!ready || closing || sandboxBusy || !done[page] || missingPrerequisite !== undefined || mutationBusy || importer.busy} onClick={() => navigate(pages[index + 1]!)}>{t("settings.quickSetup.next")}<ArrowRight aria-hidden /></Button>}
        </div>
      </footer>
    </DialogContent>
  </Dialog>;
}
