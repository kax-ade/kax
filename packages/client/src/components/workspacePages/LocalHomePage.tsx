import { useEffect, useRef, useState } from "react";
import { Download, Settings2 } from "lucide-react";
import type { Vendor } from "@cadre/protocol";
import { useT } from "../../i18n/index.js";
import { useController, useSessionState } from "../../react/context.js";
import { Button } from "../ui/button.js";
import { Switch } from "../ui/switch.js";
import { PAGE_TITLE, SECTION_LABEL } from "../ui/typography.js";
import { FOCUS_RING } from "../ui/focus.js";
import { useOpenNewChat } from "../newChat.js";
import { setupSteps, isSetUp } from "../home/setupSteps.js";
import { runEnvironmentChecks, stillSettling } from "../home/environmentChecks.js";
import { EnvironmentCheckPanel } from "../home/EnvironmentCheckPanel.js";
import { useIdleWorktreeSummary } from "../project/IdleWorktreesDialog.js";
import { useGodotCheckInput } from "../home/godotCheckInput.js";
import { useMachineEnvironment } from "../home/machineEnvironment.js";
import { modelIdentityOf } from "../modelIdentity.js";
import { useSetupMachine } from "../setup/useSetupMachine.js";
import { requestQuickSetup } from "../setup/intent.js";
import { openImportProjects, openMachineSettings } from "./route.js";
import { useMachineRoster } from "../use-sidebar-tree.js";
import { CreateProjectAction } from "./StartActions.js";

/** How often, and how many times, Home re-reads while the daemon is still checking a program. */
const SETTLE_INTERVAL_MS = 2_000;
const SETTLE_READS = 15;

/** Home stays a work hub. Configuration belongs to the full-app tutorial. */
export function LocalHomePage() {
  const t = useT();
  /*
    The machine the switcher names, as the sidebar's Machine settings row resolves it (owner,
    2026-10-20): this link replaced "App settings", whose gear is on the rail already. Absent when
    the roster has no machine, or only a session names it -- the row's own two refusals.
  */
  const { machine } = useMachineRoster();
  const settingsMachine = machine !== undefined && machine.known ? machine : undefined;
  const state = useSetupMachine();
  const progress = useSessionState((s) => s.quickSetup);
  const openChat = useOpenNewChat();
  // The setup's import step offers this once; here it can be changed afterwards.
  const autoRegister = useSessionState((s) => s.autoRegisterFolders);
  const setAutoRegister = useSessionState((s) => s.setAutoRegisterFolders);
  const ready = isSetUp(setupSteps({ connected: state.connected, machine: state.machine, node: state.node, providers: state.providers, projectCount: state.projectCount }));
  const controller = useController();
  const idleWorktrees = useIdleWorktreeSummary(state.machineId || undefined);
  // Re-read on every machine re-read, so "Check again" also looks for a Godot installed since.
  const godot = useGodotCheckInput(state.connected ? state.machineId ?? undefined : undefined, state.providers);
  /*
    The machine's own check (#1380): MCP servers, Codex's config, proxy variables, the models its
    endpoint serves. Re-run on Check again and after a fix, not on every re-read: it probes the network.
  */
  const [environmentRun, setEnvironmentRun] = useState(0);
  const environment = useMachineEnvironment(state.connected ? state.machineId || undefined : undefined, environmentRun);
  const hiddenModels = useSessionState((s) => (state.machineId ? s.hiddenModels[state.machineId] : undefined));
  const findings = runEnvironmentChecks({
    machine: state.machine, providers: state.providers, node: state.node, nodeError: state.nodeError, providersError: state.providersError, idleWorktrees, godot,
    ...(environment.issues === undefined ? {} : { environment: environment.issues }),
    ...(environment.error === undefined ? {} : { environmentError: environment.error }),
    ...(hiddenModels === undefined ? {} : { hiddenModels }),
    modelIdentity: (vendor, id) => modelIdentityOf(vendor, { id }).identity,
  });
  const [checking, setChecking] = useState(false);
  /*
    **Check again** re-reads and waits for the answer to be on screen before it is pressable again;
    **Test again** first spends one test turn on the vendor named, forcing past the cached verdict.
    Neither installs, removes or edits anything on the machine.
  */
  const recheck = async (vendor?: Vendor) => {
    const machineId = state.machineId;
    if (!machineId || checking) return;
    setChecking(true);
    setEnvironmentRun((n) => n + 1);
    try {
      if (vendor !== undefined) await controller.probeMachineProviders(machineId, { vendors: [vendor], force: true }).catch(() => undefined);
      await state.reread();
    } finally {
      setChecking(false);
    }
  };
  /*
    The daemon answers a first read before it has run each program's `--version`, and a test turn
    may be in flight; either way a re-read shortly will say more. So read again while it says so --
    bounded, because a daemon that never settles must not be polled for the life of the page.
  */
  const settling = stillSettling(state.providers);
  const settleReads = useRef(0);
  const { refresh, providers } = state;
  useEffect(() => {
    if (!settling) { settleReads.current = 0; return; }
    if (settleReads.current >= SETTLE_READS) return;
    const timer = setTimeout(() => { settleReads.current += 1; refresh(); }, SETTLE_INTERVAL_MS);
    return () => clearTimeout(timer);
  }, [settling, providers, refresh]);
  return (
    <div className="scrollbar-monaco h-full overflow-y-auto">
      <div className="mx-auto flex max-w-xl flex-col gap-4 p-6">
        <h2 className={PAGE_TITLE}>{t("workspace.home.readyTitle")}</h2>
        {ready ? <>
          <Button className="self-start" aria-label={t("workspace.home.newChatAria")} onClick={() => { if (state.machineId) openChat(state.machineId); }}>
            {t("workspace.home.newChat")}
          </Button>
          <p className="text-xs text-muted-foreground">{t("workspace.home.summary", {
            vendors: state.agents.filter((a) => ["configured", "verified", "broken"].includes(a.state)).map((a) => a.vendor === "claude" ? "Claude" : a.vendor === "codex" ? "Codex" : "Gemini").join(", "),
            count: state.projectCount,
          })}</p>
        </> : <Button className="self-start" onClick={() => requestQuickSetup()}>
          <Settings2 aria-hidden />{t(progress.state === "deferred" || progress.state === "pending" ? "settings.quickSetup.resume" : "settings.quickSetup.full")}
        </Button>}
        {/* The environment check (#1380): Home is what the app opens on, so it runs at every start. It
            also carries what this page used to say on its own -- a failed read, a failed test turn. */}
        {state.connected ? <EnvironmentCheckPanel
          findings={findings}
          machine={state.machineId && state.machine ? { machineId: state.machineId, name: state.machine.name } : undefined}
          checking={checking}
          pending={!state.settled || state.machine === undefined || settling || environment.pending}
          onRedetect={() => void recheck()}
          onRetest={(vendor) => void recheck(vendor)}
        /> : null}
        {state.connected ? <section aria-label={t("workspace.home.projectsHeading")} data-testid="home-projects" className="flex flex-col gap-3 border-t border-divider pt-3">
          <p className={SECTION_LABEL}>{t("workspace.home.projectsHeading")}</p>
          <div className="flex items-start justify-between gap-4" data-testid="home-auto-register">
            <div className="min-w-0">
              <label htmlFor="home-auto-register" className="text-sm font-medium">{t("settings.quickSetup.autoRegister")}</label>
              <p id="home-auto-register-hint" className="mt-1 text-xs text-muted-foreground">{t(autoRegister ? "workspace.home.autoRegisterOnHint" : "workspace.home.autoRegisterOffHint")}</p>
            </div>
            <Switch id="home-auto-register" aria-describedby="home-auto-register-hint" checked={autoRegister} onCheckedChange={setAutoRegister} />
          </div>
          {/* One row: create and import are the two ways a project arrives. The import itself, choosing
              folders, is the Import projects page's. */}
          <div className="flex flex-wrap items-start gap-2">
            <CreateProjectAction variant="outline" ariaLabel={t("workspace.home.createProjectAria")} />
            <Button variant="outline" size="sm" data-testid="home-import-projects" onClick={() => openImportProjects()}>
              <Download aria-hidden />{t("workspace.home.importProjects")}
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">{t("workspace.home.importProjectsHint")}</p>
        </section> : null}
        <div className="flex flex-wrap gap-3">
          {ready ? <button type="button" className={`text-xs text-muted-foreground underline ${FOCUS_RING}`} onClick={() => requestQuickSetup()}>{t("settings.quickSetup.full")}</button> : null}
          {settingsMachine ? <button type="button" data-testid="home-machine-settings" className={`text-xs text-muted-foreground underline ${FOCUS_RING}`} onClick={() => openMachineSettings({ machineId: settingsMachine.machineId, machineName: settingsMachine.name, section: "general" })}>{t("workspace.nav.machineSettings")}</button> : null}
        </div>
      </div>
    </div>
  );
}
