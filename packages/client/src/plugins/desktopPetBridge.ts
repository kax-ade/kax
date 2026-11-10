/**
 * The host side of the Desktop Pet plugin: the four `pet.*` bridge methods, answered in this page
 * from the store and the user's page activity. Nothing here goes to the daemon -- the pet mirrors
 * what the client already knows about the session it is bound to, and its position is a per-viewer
 * preference.
 *
 * Registered by `PluginWidgetLayer` (the only thing that mounts a widget), against the widget
 * contribution the frame's identity names, so a frame of any other plugin finds no handler here.
 */

import type { SessionEventMsg, SessionSummary } from "@cadre/protocol";
import {
  DESKTOP_PET_PLUGIN_ID, DESKTOP_PET_WIDGET_CONTRIBUTION, PET_EXTENT, PET_HIDE, PET_MOVE, PET_STATE,
  type PetActivity, type PetMood, type PetState,
} from "@cadre/desktop-pet-plugin/contract";
import { describeActivity } from "../components/transcript/ActivityLine.js";
import type { ActivityVerb } from "../components/transcript/activity.js";
import { t } from "../i18n/index.js";
import { registerPluginBridgeMethod } from "../workbench/pluginBridge.js";
import { movePluginWidget, setPluginWidgetExtent, setPluginWidgetHidden } from "../workbench/pluginWidgets.js";
import { pagePetActivity } from "./petActivity.js";
import { petMood } from "./petMood.js";

/** The slice of the store the pet reads, and the whole of it. */
export interface DesktopPetStateSource {
  /** The chat the pet mirrors: it is an `app`-level widget bound to no session, so it follows the active one. */
  activeSessionId?: string;
  sessions: ReadonlyMap<string, SessionSummary>;
  machines: ReadonlyMap<string, { online?: boolean }>;
  transcripts: ReadonlyMap<string, SessionEventMsg[]>;
  /** Test and scenario seam; production reads the page tracker below. */
  userActivity?: PetActivity;
}

/** One drag step may not move the widget farther than this; a hostile frame cannot fling it away. */
const MAX_STEP_PX = 400;

export function petStateFor(state: DesktopPetStateSource, machineId: string, sessionId: string, dark: boolean, userActivity?: PetActivity): PetState {
  const session = state.sessions.get(sessionId);
  const result = petMood({
    // A session that moved machines is not the one this frame was bound to.
    session: session?.machineId === machineId ? session : undefined,
    online: state.machines.get(machineId)?.online,
    events: state.transcripts.get(sessionId) ?? [],
  });
  return { mood: result.mood, activity: userActivity ?? state.userActivity ?? "idle", text: petText(result.mood, result.verb, result.target), doneText: t("session.pet.done"), hideText: t("session.pet.hide"), dark };
}

function petText(mood: PetMood, verb: ActivityVerb | undefined, target: string | undefined): string {
  switch (mood) {
    case "idle": return "";
    case "sleeping": return t("session.pet.sleeping");
    case "waiting": return t("session.pet.waiting");
    case "error": return t("session.pet.error");
    case "thinking": return t("session.agent.thinking");
    case "working":
      return describeActivity(t, { kind: "running", since: "", progressAt: "", verb: verb ?? "working", ...(target === undefined ? {} : { target }) });
  }
}

export function registerDesktopPetBridge(source: { getState(): DesktopPetStateSource }): () => void {
  const disposers: (() => void)[] = [];
  const register = (method: string, handler: Parameters<typeof registerPluginBridgeMethod>[3]["handler"]) =>
    disposers.push(registerPluginBridgeMethod(DESKTOP_PET_PLUGIN_ID, DESKTOP_PET_WIDGET_CONTRIBUTION, method, { handler }));

  register(PET_STATE, (_params, identity) => {
    // Bound to a session (an older, session-anchored mount) the pet mirrors that one; bound to
    // nothing -- the `app`-level widget -- it follows whichever chat is active.
    const state = source.getState();
    const sessionId = identity.sessionId ?? state.activeSessionId ?? "";
    const machineId = identity.machineId ?? state.sessions.get(sessionId)?.machineId ?? "";
    return petStateFor(
      state,
      machineId,
      sessionId,
      document.documentElement.classList.contains("dark"),
      state.userActivity ?? pagePetActivity(),
    );
  });
  register(PET_MOVE, (params, identity) => {
    const { dx, dy } = (params ?? {}) as { dx?: unknown; dy?: unknown };
    const step = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? Math.max(-MAX_STEP_PX, Math.min(MAX_STEP_PX, value)) : 0);
    movePluginWidget(identity.pluginId, identity.contributionId, step(dx), step(dy), {
      width: window.innerWidth,
      height: window.innerHeight,
    });
    return true;
  });
  register(PET_HIDE, (_params, identity) => {
    setPluginWidgetHidden(identity.pluginId, identity.contributionId, true);
    return true;
  });
  register(PET_EXTENT, (params, identity) => {
    // Clamped in the store: the frame reports, it does not size the page's hit-target.
    setPluginWidgetExtent(identity.pluginId, identity.contributionId, (params as { height?: unknown } | null)?.height);
    return true;
  });

  return () => {
    for (const dispose of disposers) dispose();
  };
}
