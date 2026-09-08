import { useSessionState, useStoreApi } from "../react/context.js";
import { useT, type MessageKey } from "../i18n/index.js";
import type { PluginTabState } from "../workbench/pluginRestore.js";
import type { PluginFrameTarget } from "../workbench/pluginPane.js";
import { contributionScope } from "../workbench/pluginScope.js";
import { pluginLevelAtLeast } from "@cadre/protocol";
import { openPlugin } from "./openPlugin.js";
import { openPluginStore } from "./workspacePages/route.js";
import { Button } from "./ui/button.js";

export interface PluginTabPlaceholderProps {
  state: Exclude<PluginTabState, { kind: "live" }>;
  target: PluginFrameTarget;
  title: string;
  /** Close this tab. The host never closes it on its own; this is the reader's button. */
  onClose(): void;
}

/**
 * What a plugin tab shows while it cannot show its frame: what it is waiting for, or why it never
 * will, and a way out. Rendered by the pane through a portal, so it reads the store like any other
 * component. `role="status"` while waiting -- a change of mind is expected -- and `role="alert"`
 * once gone.
 */
export function PluginTabPlaceholder({ state, target, title, onClose }: PluginTabPlaceholderProps) {
  const t = useT();
  const store = useStoreApi();
  const machine = useSessionState((s) => (target.machineId ? s.machines.get(target.machineId) : undefined));
  const machineName = machine?.name || target.machineId || "";
  const plugin = machine?.plugins?.find((candidate) => candidate.manifest.id === target.pluginId);
  const scope = plugin ? contributionScope(plugin.manifest, target.contributionId) : undefined;
  // A chat-bound tab can be reopened for the directory it worked in, when the contribution accepts a
  // project and the tab knows its directory. Offered while the chat is missing as well as once it
  // ended: a chat archived out of the list never comes back, and the reader must not be stuck.
  const canReopenForProject = target.workspacePath !== undefined && target.machineId !== undefined
    && scope !== undefined && pluginLevelAtLeast("project", scope.min);

  const message = state.kind === "waiting"
    ? state.reason === "machine-unknown" ? t("workspace.pluginTab.waitingMachineUnknown", { machine: machineName })
      : state.reason === "machine-offline" ? t("workspace.pluginTab.waitingMachineOffline", { machine: machineName })
        : state.reason === "roster-pending" ? t("workspace.pluginTab.waitingRoster", { machine: machineName })
          : state.reason === "document-pending" ? t("workspace.pluginTab.waitingDocument", { plugin: title })
            : t("workspace.pluginTab.waitingSession")
    : state.reason === "disabled" ? t("workspace.pluginTab.goneDisabled", { plugin: title, machine: machineName })
      : state.reason === "no-document" ? t("workspace.pluginTab.goneNoDocument", { plugin: title })
        // FOLLOW-UP: `goneNoLoader` is not yet in the en/zh-CN catalogs (both were mid-edit by another
        // change when this reason was added); the default renders until the two entries land, and
        // adding them completes this line without touching it. Suggested zh-CN:
        // "此版本的 CADRE 没有插件加载器，无法显示 {{plugin}}。"
        : state.reason === "no-loader" ? t("workspace.pluginTab.goneNoLoader" as MessageKey, { plugin: title, defaultValue: "This build of CADRE ships no plugin loader, so it cannot show {{plugin}}." })
          : t("workspace.pluginTab.goneSessionEnded");

  const reopen = () => {
    void openPlugin({ store }, { pluginId: target.pluginId, contributionId: target.contributionId, title }, { machineId: target.machineId, workspacePath: target.workspacePath })
      .then((outcome) => { if (outcome === "opened") onClose(); });
  };

  return (
    <div role={state.kind === "waiting" ? "status" : "alert"} data-cadre-plugin-placeholder={state.kind} data-cadre-plugin-reason={state.reason}
      className="flex h-full w-full flex-col items-center justify-center gap-3 p-6 text-center text-sm text-muted-foreground">
      <p className="max-w-md">{message}</p>
      <div className="flex flex-wrap justify-center gap-2">
        {(state.kind === "gone" && state.reason === "disabled") && (
          <Button size="sm" variant="outline" onClick={() => openPluginStore(target.machineId)}>{t("workspace.pluginTab.openStore")}</Button>
        )}
        {((state.kind === "gone" && state.reason === "session-ended") || (state.kind === "waiting" && state.reason === "session-unknown")) && canReopenForProject && (
          <Button size="sm" variant="outline" onClick={reopen}>{t("workspace.pluginTab.reopenForProject", { directory: target.workspacePath! })}</Button>
        )}
        <Button size="sm" variant="ghost" onClick={onClose}>{t("workspace.pluginTab.close")}</Button>
      </div>
    </div>
  );
}
