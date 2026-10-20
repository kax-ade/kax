import { AlertTriangle, Download, Settings2 } from "lucide-react";
import { useT } from "../../i18n/index.js";
import { useSessionState } from "../../react/context.js";
import { Button } from "../ui/button.js";
import { Switch } from "../ui/switch.js";
import { PAGE_TITLE, SECTION_LABEL } from "../ui/typography.js";
import { FOCUS_RING } from "../ui/focus.js";
import { useOpenNewChat } from "../newChat.js";
import { setupSteps, isSetUp, agentsToWarnAbout } from "../home/setupSteps.js";
import { useSetupMachine } from "../setup/useSetupMachine.js";
import { requestQuickSetup } from "../setup/intent.js";
import { openImportProjects, openMachineSettings } from "./route.js";
import { useMachineRoster } from "../use-sidebar-tree.js";
import { CreateProjectAction } from "./StartActions.js";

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
  const { broken } = agentsToWarnAbout(state.agents);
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
        {state.error ? <p role="alert" className="text-sm text-destructive">{state.error}</p> : null}
        {state.connected && broken.length > 0 ? <section className="flex flex-col gap-2 text-sm" role="alert">
          <AlertTriangle className="size-4 text-warn" aria-hidden />
          {broken.map((a) => <p key={a.vendor} className="break-words">{t("workspace.home.agentBroken", { vendor: a.vendor, reason: a.reason ?? "" })}</p>)}
          <Button variant="outline" className="self-start" onClick={() => requestQuickSetup("agent")}>{t("settings.quickSetup.connection")}</Button>
        </section> : null}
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
