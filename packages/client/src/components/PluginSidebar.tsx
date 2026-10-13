import { PluginIcon } from "./pluginIcon.js";
import { useEffect, useId, useState } from "react";
import { ChevronDown, ChevronRight, Puzzle } from "lucide-react";
import { useController, useSessionState, useStoreApi } from "../react/context.js";
import { useT } from "../i18n/index.js";
import { useChatListModel } from "./use-chat-list.js";
import type { ChatListModel } from "./session-list.js";
import { pluginHeaderActions, type PluginHeaderAction } from "./pluginHeaderActions.js";
import { contributionAvailability, machineSupportedLevels, openPlugin, type PluginProjectCandidate } from "./openPlugin.js";
import { openPluginStore } from "./workspacePages/route.js";
import { normalize } from "../fs/sandbox.js";
import { FOCUS_RING, FOCUS_RING_ROW } from "./ui/focus.js";
import { EYEBROW } from "./ui/typography.js";
import { cn } from "../lib/utils.js";
import { Button } from "./ui/button.js";

/** Every checkout of the active project on a machine the roster knows: where a project plugin may open. */
export function pluginProjectTargets(model: ChatListModel): PluginProjectCandidate[] {
  if (!model.active || model.active.kind === "none") return [];
  return model.hosts.filter((host) => host.known).flatMap((host) =>
    host.paths.map(({ path }) => ({ machineId: host.machineId, machineName: host.name, workspacePath: normalize(path) })),
  );
}

/**
 * The project-level entry point: the active project's plugins, opened for one of its checkouts
 * without a chat. Stands at `project`, so it offers only contributions whose `scope.min` allows
 * that, and hands `openPlugin` the checkouts it knows -- one machine's when only one has any, else
 * none and the resolver's picker asks which.
 */
export function PluginSidebar() {
  const t = useT();
  const controller = useController();
  const store = useStoreApi();
  const model = useChatListModel();
  const machines = useSessionState((s) => s.machines);
  const contextId = useSessionState((s) => s.active.contextId);
  const installed = useSessionState((s) => s.installedPlugins);
  const targets = pluginProjectTargets(model);
  const [expanded, setExpanded] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const contentId = useId();
  useEffect(() => { setError(undefined); }, [contextId, model.active?.key]);
  const actions = [...new Map(targets.flatMap((target) => pluginHeaderActions(machines.get(target.machineId)?.plugins, "project", installed))
    .map((action) => [`${action.pluginId}:${action.contributionId}`, action] as const)).values()];
  const eligible = (action: PluginHeaderAction) => targets.filter((target) =>
    contributionAvailability(store.getState(), action, { machineId: target.machineId, workspacePath: target.workspacePath }) === undefined);
  const machineIds = [...new Set(targets.map((target) => target.machineId))];
  const online = machineIds.filter((id) => machines.get(id)?.online !== false);
  const failed = online.filter((id) => machines.get(id)?.pluginsError);
  const loading = online.some((id) => machines.get(id)?.plugins === undefined && !machines.get(id)?.pluginsError);
  const outdated = online.some((id) => machines.get(id)?.plugins !== undefined && !machineSupportedLevels(machines.get(id)).includes("project"));
  async function open(action: PluginHeaderAction) {
    if (busy) return;
    setBusy(true); setError(undefined);
    const context = store.getState().active.contextId;
    const projectKey = store.getState().activeProjectKey;
    const candidates = eligible(action);
    const oneMachine = new Set(candidates.map((candidate) => candidate.machineId)).size === 1 ? candidates[0]!.machineId : undefined;
    try {
      // A tab is for the project the reader clicked in; one they have since left is not opened.
      const outcome = await openPlugin({ store }, action, oneMachine ? { machineId: oneMachine } : {},
        { projects: candidates, stillWanted: (state) => state.activeProjectKey === projectKey });
      if (typeof outcome === "object" && store.getState().active.contextId === context) setError(t("workspace.pluginSidebar.openFailed"));
    } catch { if (store.getState().active.contextId === context) setError(t("workspace.pluginSidebar.openFailed")); }
    finally { setBusy(false); }
  }
  return <section aria-label={t("workspace.pluginSidebar.heading")} className="flex max-h-[30%] shrink-0 flex-col px-2 pb-2">
    <button type="button" aria-label={t("workspace.pluginSidebar.toggle")} aria-expanded={expanded} aria-controls={contentId} onClick={() => setExpanded(!expanded)}
      className={cn(EYEBROW, "flex items-center gap-1 px-1 py-2", FOCUS_RING)}>
      {expanded ? <ChevronDown className="h-3 w-3" aria-hidden /> : <ChevronRight className="h-3 w-3" aria-hidden />}
      {t("workspace.pluginSidebar.heading")}
    </button>
    {expanded && <div id={contentId} className="scrollbar-monaco min-h-0 overflow-y-auto">
      {targets.length === 0 ? <p className="px-2 py-1 text-xs text-muted-foreground">{t("workspace.pluginSidebar.noProject")}</p>
        : online.length === 0 ? <p className="px-2 py-1 text-xs text-muted-foreground">{t("workspace.pluginSidebar.offline")}</p> : null}
      {actions.map((action) => {
        // The icon is read from a machine whose roster carries the entry, since one action stands
        // for all of the project's machines. An online holder first: an offline machine's roster is
        // a cached snapshot, and a read sent there fails while another machine could have answered.
        const holders = targets.flatMap((target) => (machines.get(target.machineId)?.plugins ?? [])
          .filter((plugin) => plugin.manifest.id === action.pluginId).map((plugin) => ({ machineId: target.machineId, plugin })));
        const held = holders.find(({ machineId }) => machines.get(machineId)?.online !== false) ?? holders[0];
        return <button key={`${action.pluginId}:${action.contributionId}`} type="button"
        disabled={eligible(action).length === 0} aria-disabled={busy || eligible(action).length === 0} aria-label={t("workspace.pluginStore.openAria", { plugin: action.title })}
        className={cn("flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-sm hover:bg-accent aria-disabled:opacity-50", FOCUS_RING_ROW)}
        onClick={() => void open(action)}>
        <span className="shrink-0">{held ? <PluginIcon machineId={held.machineId} plugin={held.plugin} className="h-6 w-6 rounded-lg" /> : <Puzzle className="h-6 w-6 text-muted-foreground" aria-hidden />}</span><span className="min-w-0 leading-snug [overflow-wrap:anywhere]">{action.title}</span>
      </button>; })}
      {loading && <p role="status" className="px-2 py-1 text-xs text-muted-foreground">{t("workspace.pluginSidebar.loading")}</p>}
      {outdated && <p className="px-2 py-1 text-xs text-muted-foreground">{t("workspace.pluginSidebar.upgrade")}</p>}
      {failed.length > 0 && <div className="flex flex-wrap items-center gap-2 px-2 py-1">
        <p role="alert" className="text-xs text-destructive">{t("workspace.pluginSidebar.readFailed")}</p>
        <Button type="button" size="xs" variant="ghost"
          onClick={() => { void Promise.all(failed.map((id) => controller.readMachinePlugins(id))).catch(() => setError(t("workspace.pluginSidebar.readFailed"))); }}>
          {t("workspace.pluginSidebar.retry")}
        </Button>
      </div>}
      {!loading && !failed.length && !actions.length && targets.length > 0 && online.length > 0 && <p className="px-2 py-1 text-xs text-muted-foreground">{t("workspace.pluginSidebar.empty")}</p>}
      {!actions.length && <a href="#plugins" className={cn("px-2 py-1 text-xs text-muted-foreground hover:text-foreground", FOCUS_RING)} onClick={(event) => { event.preventDefault(); openPluginStore(); }}>{t("workspace.pluginSidebar.browse")}</a>}
      {error && <p role="alert" className="px-2 py-1 text-xs text-destructive">{error}</p>}
    </div>}
  </section>;
}
