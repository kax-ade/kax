import { selectEnabledAppPlugins } from "../store/enabledAppPlugins.js";
/**
 * Plugin widgets floating over the workbench: one sandboxed frame per installed, shown `widget`
 * contribution. A widget is an `app`-level instance -- bound to no machine and no chat, gated by the
 * app-wide installed set alone -- that *observes* the active session through its host methods, so
 * switching chats never rebuilds it.
 *
 * Every security decision is the editor pane's, reused rather than restated: `PluginFrameController`
 * owns the iframe, the bridge and the load rule (`workbench/pluginPane.tsx`), so a widget is granted
 * a frame under exactly the conditions a tab is. What this layer adds is *where* it sits -- a fixed
 * box anchored to the bottom-right corner, moved by the frame's own drag gesture through `pet.move`
 * and remembered per viewer (`workbench/pluginWidgets.ts`) -- and the pet's host methods,
 * registered here because this is the only thing that mounts a widget.
 *
 * # Why a machine is named for something no machine has a say in
 *
 * *Whether* a widget is offered is the installed set's answer alone, and no machine's roster or
 * liveness changes it. But a widget's frame *document* is a file in a package, and a package lives
 * on a machine -- so the active session's machine is passed as `rosterMachineId`: the place its
 * bytes are read from, never a gate. With no active session (a draft, the home page), or one on a
 * machine without the package, it is the first machine whose roster reports the plugin
 * (`machineReportingPlugin`): a widget whose document had nowhere to be read from would sit as an
 * empty full-height box over the page's own controls. A widget is offered before one is known and
 * survives that machine going offline (the document is already read, and `pluginTabState` never
 * consults a machine for an `app` tab); what it cannot do is *first* paint with no machine ever
 * having answered, because there is nowhere to read the document from until one has.
 */

import { useEffect, useRef, useSyncExternalStore } from "react";
import { useSessionState, useStoreApi } from "../react/context.js";
import { registerDesktopPetBridge } from "../plugins/desktopPetBridge.js";
import { PluginFrameController, type PluginFrameTarget } from "../workbench/pluginPane.js";
import { machinePlugin, machineReportingPlugin, onMachinePluginsChanged } from "../workbench/pluginRegistry.js";
import {
  onPluginWidgetPrefsChanged,
  pluginWidgetExtent,
  pluginWidgetPrefs,
  type PluginWidgetPrefs,
  WIDGET_WIDTH,
  widgetFits,
  widgetPlacement,
} from "../workbench/pluginWidgets.js";
import { pluginWidgetActions } from "./pluginHeaderActions.js";

export function usePluginWidgetPrefs(pluginId: string, contributionId: string): PluginWidgetPrefs {
  return useSyncExternalStore(onPluginWidgetPrefsChanged, () => pluginWidgetPrefs(pluginId, contributionId));
}

export function PluginWidgetLayer() {
  const store = useStoreApi();
  const installed = useSessionState(selectEnabledAppPlugins);
  // Where the document is read from, not what decides the widget is offered. See the header.
  const machineId = useSessionState((s) => (s.activeSessionId ? s.sessions.get(s.activeSessionId)?.machineId : undefined));
  // Registered once per layer, for as long as it lives: the frame's identity names this plugin and
  // contribution, so no other frame can reach these handlers.
  useEffect(() => registerDesktopPetBridge(store), [store]);
  return (
    <>
      {pluginWidgetActions(installed).map((action) => (
        <PluginWidget
          key={`${action.pluginId}:${action.contributionId}`}
          target={{
            pluginId: action.pluginId,
            contributionId: action.contributionId,
            rosterMachineId: machineId,
            title: action.title,
          }}
        />
      ))}
    </>
  );
}

function PluginWidget({ target: offered }: { target: PluginFrameTarget }) {
  // The active session's machine when its roster has the package, else any machine's that does.
  const active = offered.rosterMachineId;
  const rosterMachineId = useSyncExternalStore(onMachinePluginsChanged, () =>
    active !== undefined && machinePlugin(active, offered.pluginId) ? active : (machineReportingPlugin(offered.pluginId) ?? active));
  const target: PluginFrameTarget = { ...offered, rosterMachineId };
  const prefs = usePluginWidgetPrefs(target.pluginId, target.contributionId);
  // How tall the frame says it is drawn: the stage, plus the bubble while one is up. The box follows
  // so the page under the empty part of a full-height box stays clickable. See `PetExtent`.
  const extent = useSyncExternalStore(onPluginWidgetPrefsChanged, () => pluginWidgetExtent(target.pluginId, target.contributionId));
  const host = useRef<HTMLDivElement>(null);
  const controller = useRef<PluginFrameController | undefined>(undefined);
  const viewport = useSyncExternalStore(
    (notify) => {
      window.addEventListener("resize", notify);
      return () => window.removeEventListener("resize", notify);
    },
    () => `${window.innerWidth}x${window.innerHeight}`,
  );
  const [width, height] = viewport.split("x").map(Number) as [number, number];
  const viewportSize = { width, height };
  const fits = widgetFits(viewportSize);

  useEffect(() => {
    if (prefs.hidden || !fits || !host.current) return;
    // A roster that says no unmounts this component through `pluginWidgetActions`; the controller's
    // own close callback has nothing left to do.
    const frames = new PluginFrameController(() => {});
    frames.attachTo(host.current);
    controller.current = frames;
    return () => {
      frames.dispose();
      controller.current = undefined;
    };
  }, [prefs.hidden, fits]);

  useEffect(() => {
    controller.current?.setTarget(target);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the target's fields: `target` itself is a fresh object each render
  }, [prefs.hidden, fits, target.pluginId, target.contributionId, target.rosterMachineId, target.title]);

  if (prefs.hidden || !fits) return null;
  const { right, bottom } = widgetPlacement(prefs, viewportSize);
  return (
    <div
      data-cadre-plugin-widget={`${target.pluginId}:${target.contributionId}`}
      className="fixed z-40"
      // `color-scheme: normal` on the host box, matched by the frame's own root: a frame whose
      // colour scheme differs from its embedder is painted on an opaque canvas, and the pet has to
      // sit on the page, not on a white card.
      style={{ right, bottom, width: WIDGET_WIDTH, height: extent, colorScheme: "normal" }}
    >
      <div ref={host} style={{ width: "100%", height: "100%" }} />
    </div>
  );
}
