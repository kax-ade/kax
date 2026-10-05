import { Pin } from "lucide-react";
import { useSessionState, useStoreApi } from "../react/context.js";
import { useT } from "../i18n/index.js";
import { cn } from "../lib/utils.js";
import { FOCUS_RING } from "./ui/focus.js";
import { PluginIcon } from "./pluginIcon.js";
import { pluginHeaderActions, type PluginHeaderAction } from "./pluginHeaderActions.js";
import { openPlugin } from "./openPlugin.js";
import { pluginPinKey } from "../store/pins.js";
import { EYEBROW } from "./ui/typography.js";
import { HIT_TARGET_24 } from "./ui/hit-target.js";
import { Tooltip } from "./ui/tooltip.js";

/**
 * The stored identity of a pinned plugin row: the contribution, not just the plugin.
 *
 * A manifest can contribute several things — `asset-studio` ships an editor *and* a service — and a
 * row in this band is one openable thing. Pinning the plugin would mean one pin lighting up two
 * rows, with no way to keep the one you use and drop the one you do not.
 */
export function pluginContributionRef(action: Pick<PluginHeaderAction, "pluginId" | "contributionId">): string {
  return `${action.pluginId}:${action.contributionId}`;
}

/**
 * **Pinned plugins, above the chats.**
 *
 * A *curated* list, and the distinction is what makes this defensible after #643 removed the sidebar
 * plugin section: that one listed every enabled plugin, which was a second browser for something the
 * Plugin Store page already browses, and it grew with every install. This holds only what a reader
 * pinned, draws nothing at all when they have pinned nothing, and so is a shortcut rather than a
 * catalogue. The Plugin Store remains the place you *find* a plugin; this is where you keep the two
 * you open every day.
 *
 * Scoped to the machine in scope, because a plugin is installed *on a machine* (`MachineInfo.plugins`)
 * — the same id on two boxes is two installations, and a pin that ignored the machine would light up
 * a row on a box where the plugin is not present.
 *
 * Opened at `project` scope, which is the widest a sidebar row can claim: there is no session here to
 * bind to. A project-scoped contribution needs a project, and the active one is derived from the
 * focused tab — so pinned plugins opened while a chat is in front of you bind without asking, and
 * one opened from Settings falls through to `openPlugin`'s own picker.
 */
export function PinnedPluginBand({ machineId }: { machineId?: string }) {
  const t = useT();
  const store = useStoreApi();
  const machines = useSessionState((s) => s.machines);
  const installed = useSessionState((s) => s.installedPlugins);
  const pins = useSessionState((s) => s.pinnedPlugins);
  const setPluginPinned = useSessionState((s) => s.setPluginPinned);

  const machine = machineId === undefined ? undefined : machines.get(machineId);
  const actions = machineId === undefined
    ? []
    : pluginHeaderActions(machine?.plugins, "project", installed)
      .filter((action) => pins[pluginPinKey(machineId, pluginContributionRef(action))] === true);

  if (machineId === undefined || actions.length === 0) return null;

  return (
    <section aria-label={t("session.chatList.pinnedPluginsAria")} className="mb-1">
      <p aria-hidden className={`${EYEBROW} flex items-center gap-1 px-2 pt-1`}>
        <Pin className="h-2.5 w-2.5" />
        {t("session.chatList.pinnedPluginsHeading")}
      </p>
      <ul>
        {actions.map((action) => {
          const plugin = (machine?.plugins ?? []).find((held) => held.manifest.id === action.pluginId);
          return (
            <li key={pluginContributionRef(action)} className="group relative rounded-md hover:bg-foreground/[0.08]">
              <button
                type="button"
                aria-label={t("workspace.pluginStore.openAria", { plugin: action.title })}
                className={cn("flex w-full min-w-0 items-center gap-2 rounded-md py-1.5 pl-2 pr-7 text-left", FOCUS_RING)}
                onClick={() => { void openPlugin({ store }, action, { machineId }, {}); }}
              >
                {plugin ? (
                  <PluginIcon plugin={plugin} className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                ) : (
                  <span className="h-3.5 w-3.5 shrink-0" aria-hidden />
                )}
                <span className="min-w-0 flex-1 truncate text-xs">{action.title}</span>
              </button>
              {/* Unpinning is the only thing you can do to a row here, so it is a button on the row
                  rather than a menu of one item. Revealed on hover and focus, like the session row's
                  own menu trigger: a permanent glyph per row is a column of chrome. */}
              {/* The tooltip's wrapper takes the placement over the row (`Tooltip`'s `anchorClassName`). */}
              <Tooltip label={t("session.chatList.unpinPlugin")} anchorClassName="absolute right-1 top-1/2 -translate-y-1/2">
                <button
                  type="button"
                  aria-label={t("session.chatList.unpinPlugin")}
                  className={cn(
                    "rounded p-1 text-muted-foreground opacity-0 hover:bg-accent hover:text-foreground focus:opacity-100 group-hover:opacity-100 any-pointer-coarse:opacity-100",
                    HIT_TARGET_24,
                    FOCUS_RING,
                  )}
                  onClick={() => setPluginPinned(machineId, pluginContributionRef(action), false)}
                >
                  <Pin className="h-3 w-3" aria-hidden />
                </button>
              </Tooltip>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
