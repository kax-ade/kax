import { PluginIcon } from "./pluginIcon.js";
import { useEffect, useId, useState } from "react";
import { ChevronDown, ChevronRight, Puzzle } from "lucide-react";
import { useController, useSessionState, useStoreApi } from "../react/context.js";
import { useT } from "../i18n/index.js";
import { useChatListModel } from "./use-chat-list.js";
import { pluginHeaderActions, type PluginHeaderAction } from "./pluginHeaderActions.js";
import { openProjectPlugin, pluginProjectAvailable, pluginProjectTargets, type PluginProjectTarget } from "./pluginProjects.js";
import { openPluginStore } from "./workspacePages/route.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { FOCUS_RING } from "./ui/focus.js";
import { cn } from "../lib/utils.js";

export function PluginSidebar() {
  const t = useT();
  const controller = useController();
  const store = useStoreApi();
  const model = useChatListModel();
  const machines = useSessionState((s) => s.machines);
  const contextId = useSessionState((s) => s.active.contextId);
  const targets = pluginProjectTargets(model);
  const [expanded, setExpanded] = useState(true);
  const [choosing, setChoosing] = useState<PluginHeaderAction>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const contentId = useId();
  useEffect(() => { setChoosing(undefined); setError(undefined); }, [contextId, model.active?.key]);
  const actions = [...new Map(targets.flatMap((target) => pluginHeaderActions(machines.get(target.machineId)?.plugins))
    .map((action) => [`${action.pluginId}:${action.contributionId}`, action] as const)).values()];
  const eligible = (action: PluginHeaderAction) => targets.filter((target) => pluginProjectAvailable(machines.get(target.machineId), action));
  const machineIds = [...new Set(targets.map((target) => target.machineId))];
  const online = machineIds.filter((id) => machines.get(id)?.online !== false);
  const failed = online.filter((id) => machines.get(id)?.pluginsError);
  const loading = online.some((id) => machines.get(id)?.plugins === undefined && !machines.get(id)?.pluginsError);
  const outdated = online.some((id) => machines.get(id)?.plugins !== undefined && !machines.get(id)?.supportsProjectContext);
  async function open(action: PluginHeaderAction, target: PluginProjectTarget) {
    if (busy) return;
    setChoosing(undefined); setBusy(true); setError(undefined);
    const context = store.getState().active.contextId;
    try { await openProjectPlugin(store, target, action); }
    catch { if (store.getState().active.contextId === context) setError(t("workspace.pluginSidebar.openFailed")); }
    finally { setBusy(false); }
  }
  return <section aria-label={t("workspace.pluginSidebar.heading")} className="flex max-h-[30%] shrink-0 flex-col px-2 pb-2">
    <button type="button" aria-label={t("workspace.pluginSidebar.toggle")} aria-expanded={expanded} aria-controls={contentId} onClick={() => setExpanded(!expanded)}
      className={cn("flex items-center gap-1 px-1 py-2 text-[10px] uppercase tracking-wider text-muted-foreground", FOCUS_RING)}>
      {expanded ? <ChevronDown className="h-3 w-3" aria-hidden /> : <ChevronRight className="h-3 w-3" aria-hidden />}
      {t("workspace.pluginSidebar.heading")}
    </button>
    {expanded && <div id={contentId} className="scrollbar-monaco min-h-0 overflow-y-auto">
      {targets.length === 0 ? <p className="px-2 py-1 text-xs text-muted-foreground">{t("workspace.pluginSidebar.noProject")}</p>
        : online.length === 0 ? <p className="px-2 py-1 text-xs text-muted-foreground">{t("workspace.pluginSidebar.offline")}</p> : null}
      {actions.map((action) => {
        const plugin = targets.flatMap((target) => machines.get(target.machineId)?.plugins ?? []).find((plugin) => plugin.manifest.id === action.pluginId);
        return <button key={`${action.pluginId}:${action.contributionId}`} type="button"
        disabled={busy || eligible(action).length === 0} aria-label={t("workspace.pluginStore.openAria", { plugin: action.title })}
        className={cn("flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-sm hover:bg-accent disabled:opacity-50", FOCUS_RING)}
        onClick={() => { const options = eligible(action); if (options.length === 1) void open(action, options[0]!); else setChoosing(action); }}>
        <span className="shrink-0">{plugin ? <PluginIcon plugin={plugin} className="h-6 w-6 rounded-lg" /> : <Puzzle className="h-6 w-6 text-muted-foreground" aria-hidden />}</span><span className="min-w-0 leading-snug [overflow-wrap:anywhere]">{action.title}</span>
      </button>; })}
      {loading && <p role="status" className="px-2 py-1 text-xs text-muted-foreground">{t("workspace.pluginSidebar.loading")}</p>}
      {outdated && <p className="px-2 py-1 text-xs text-muted-foreground">{t("workspace.pluginSidebar.upgrade")}</p>}
      {failed.length > 0 && <button type="button" className="px-2 py-1 text-left text-xs text-destructive"
        onClick={() => { void Promise.all(failed.map((id) => controller.readMachinePlugins(id))).catch(() => setError(t("workspace.pluginSidebar.readFailed"))); }}>
        {t("workspace.pluginSidebar.readFailed")}
      </button>}
      {!loading && !failed.length && !actions.length && targets.length > 0 && online.length > 0 && <p className="px-2 py-1 text-xs text-muted-foreground">{t("workspace.pluginSidebar.empty")}</p>}
      {!actions.length && <a href="#plugins" className={cn("px-2 py-1 text-xs text-muted-foreground hover:text-foreground", FOCUS_RING)} onClick={(event) => { event.preventDefault(); openPluginStore(); }}>{t("workspace.pluginSidebar.browse")}</a>}
      {error && <p role="alert" className="px-2 py-1 text-xs text-destructive">{error}</p>}
    </div>}
    <Dialog open={choosing !== undefined} onOpenChange={(open) => { if (!open) setChoosing(undefined); }}>
      <DialogContent><DialogHeader><DialogTitle>{t("workspace.pluginSidebar.chooseTarget")}</DialogTitle>
        <DialogDescription>{choosing?.title}</DialogDescription></DialogHeader>
        {choosing && eligible(choosing).map((target) => <button key={`${target.machineId}:${target.workspacePath}`} type="button"
          className={cn("rounded-md px-3 py-2 text-left hover:bg-accent", FOCUS_RING)} onClick={() => void open(choosing, target)}>
          <span className="block text-sm">{target.machineName}</span><span className="block break-all text-xs text-muted-foreground">{target.workspacePath}</span>
        </button>)}
      </DialogContent>
    </Dialog>
  </section>;
}
