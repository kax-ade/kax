import { selectEnabledAppPlugins } from "../store/enabledAppPlugins.js";
/**
 * Plugin widgets floating over the workbench: one sandboxed frame per installed, shown `widget`
 * contribution. A widget is an `app`-level instance -- bound to no machine and no chat, gated by the
 * app-wide installed set alone -- that *observes* the active session through its host methods, so
 * switching chats never rebuilds it, and it is there with no daemon in reach at all.
 *
 * Every security decision is the editor pane's, reused rather than restated: `PluginFrameController`
 * owns the iframe, the bridge and the load rule (`workbench/pluginPane.tsx`), so a widget is granted
 * a frame under exactly the conditions a tab is. What this layer adds is *where* it sits -- a fixed
 * box anchored to the bottom-right corner, moved by the frame's own drag gesture through `pet.move`
 * and remembered per viewer (`workbench/pluginWidgets.ts`) -- and the pet's host methods,
 * registered here because this is the only thing that mounts a widget.
 */

import { useEffect, useRef, useSyncExternalStore } from "react";
import { useSessionState, useStoreApi } from "../react/context.js";
import { registerDesktopPetBridge } from "../plugins/desktopPetBridge.js";
import { PluginFrameController, type PluginFrameTarget } from "../workbench/pluginPane.js";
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
            title: action.title,
          }}
        />
      ))}
    </>
  );
}

function PluginWidget({ target }: { target: PluginFrameTarget }) {
  const prefs = usePluginWidgetPrefs(target.pluginId, target.contributionId);
  // How tall the frame says it is drawn: the stage, plus the bubble while one is up. The box follows
  // so the page under the empty part of a full-height box stays clickable. See `PetExtent`.
  const extent = useSyncExternalStore(onPluginWidgetPrefsChanged, () => pluginWidgetExtent(target.pluginId, target.contributionId));
  const host = useRef<HTMLDivElement>(null);
  const controller = useRef<PluginFrameController>();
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
  }, [prefs.hidden, fits, target.pluginId, target.contributionId, target.title]);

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
