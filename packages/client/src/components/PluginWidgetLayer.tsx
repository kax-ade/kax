/**
 * Plugin widgets floating over the workbench: one sandboxed frame per enabled, shown `widget`
 * contribution of the active session's machine, following that session as the reader moves between
 * chats.
 *
 * Every security decision is the editor pane's, reused rather than restated: `PluginFrameController`
 * owns the iframe, the bridge and the roster's tri-state load rule (`workbench/pluginPane.ts`), so a
 * widget is granted a frame under exactly the conditions a tab is. What this layer adds is *where* it
 * sits -- a fixed box anchored to the bottom-right corner, moved by the frame's own drag gesture
 * through `pet.move` and remembered per viewer (`workbench/pluginWidgets.ts`) -- and the pet's
 * host methods, registered here because this is the only thing that mounts a widget.
 */

import { useEffect, useRef, useSyncExternalStore } from "react";
import { useSessionState, useStoreApi } from "../react/context.js";
import { registerDesktopPetBridge } from "../plugins/desktopPetBridge.js";
import { PluginFrameController, type PluginFrameTarget } from "../workbench/pluginPane.js";
import {
  onPluginWidgetPrefsChanged,
  pluginWidgetPrefs,
  type PluginWidgetPrefs,
} from "../workbench/pluginWidgets.js";
import { pluginWidgetActions } from "./pluginHeaderActions.js";

/** The box every widget gets. The pet's frame lays itself out at the bottom of it. */
export const WIDGET_WIDTH = 200;
export const WIDGET_HEIGHT = 236;
const MARGIN = 24;

export function usePluginWidgetPrefs(pluginId: string, contributionId: string): PluginWidgetPrefs {
  return useSyncExternalStore(onPluginWidgetPrefsChanged, () => pluginWidgetPrefs(pluginId, contributionId));
}

/** Where the box lands, kept fully inside the viewport whatever the stored offset says. */
export function widgetPlacement(
  prefs: Pick<PluginWidgetPrefs, "dx" | "dy">,
  viewport: { width: number; height: number },
): { right: number; bottom: number } {
  const maxRight = Math.max(0, viewport.width - WIDGET_WIDTH);
  const maxBottom = Math.max(0, viewport.height - WIDGET_HEIGHT);
  return {
    right: Math.min(maxRight, Math.max(0, MARGIN - prefs.dx)),
    bottom: Math.min(maxBottom, Math.max(0, MARGIN - prefs.dy)),
  };
}

export function PluginWidgetLayer() {
  const store = useStoreApi();
  const activeSessionId = useSessionState((s) => s.activeSessionId);
  const machineId = useSessionState((s) => (s.activeSessionId ? s.sessions.get(s.activeSessionId)?.machineId : undefined));
  const plugins = useSessionState((s) => (machineId ? s.machines.get(machineId)?.plugins : undefined));
  // Registered once per layer, for as long as it lives: the frame's identity names this plugin and
  // contribution, so no other frame can reach these handlers.
  useEffect(() => registerDesktopPetBridge(store), [store]);
  if (!activeSessionId || !machineId) return null;
  return (
    <>
      {pluginWidgetActions(plugins).map((action) => (
        <PluginWidget
          key={`${action.pluginId}:${action.contributionId}`}
          target={{
            pluginId: action.pluginId,
            contributionId: action.contributionId,
            sessionId: activeSessionId,
            machineId,
            title: action.title,
          }}
        />
      ))}
    </>
  );
}

function PluginWidget({ target }: { target: PluginFrameTarget }) {
  const prefs = usePluginWidgetPrefs(target.pluginId, target.contributionId);
  const host = useRef<HTMLDivElement>(null);
  const controller = useRef<PluginFrameController>();
  const viewport = useSyncExternalStore(
    (notify) => {
      window.addEventListener("resize", notify);
      return () => window.removeEventListener("resize", notify);
    },
    () => `${window.innerWidth}x${window.innerHeight}`,
  );

  useEffect(() => {
    if (prefs.hidden || !host.current) return;
    // A roster that says no unmounts this component through `pluginWidgetActions`; the controller's
    // own close callback has nothing left to do.
    const frames = new PluginFrameController(() => {});
    frames.attachTo(host.current);
    controller.current = frames;
    return () => {
      frames.dispose();
      controller.current = undefined;
    };
  }, [prefs.hidden]);

  useEffect(() => {
    controller.current?.setTarget(target);
  }, [prefs.hidden, target.pluginId, target.contributionId, target.sessionId, target.machineId, target.title]);

  if (prefs.hidden) return null;
  const [width, height] = viewport.split("x").map(Number) as [number, number];
  const { right, bottom } = widgetPlacement(prefs, { width, height });
  return (
    <div
      data-cadre-plugin-widget={`${target.pluginId}:${target.contributionId}`}
      className="fixed z-40"
      // `color-scheme: normal` on the host box, matched by the frame's own root: a frame whose
      // colour scheme differs from its embedder is painted on an opaque canvas, and the pet has to
      // sit on the page, not on a white card.
      style={{ right, bottom, width: WIDGET_WIDTH, height: WIDGET_HEIGHT, colorScheme: "normal" }}
    >
      <div ref={host} style={{ width: "100%", height: "100%" }} />
    </div>
  );
}
