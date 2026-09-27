/**
 * The one way a plugin editor is opened, behind every entry point.
 *
 * An entry point supplies the anchors it stands on -- a session header supplies its machine,
 * directory and chat; a project sidebar its machine and directory; the Plugin Store whatever its
 * route knows -- and the contribution's declared `scope` decides the rest: truncated to `max` when
 * the entry point stands deeper than the contribution can use, and filled in through one generic
 * picker when it stands shallower than `min`. Entry points filter what they offer so the in-context
 * menus never prompt; the Store and a command palette start with less and may.
 *
 * Every `await` in here -- the dynamic import of the pane, the picker -- is followed by a fresh
 * read of the store: the reader may have switched connection, the machine may have gone offline,
 * the plugin may have been turned off. That re-check used to be hand-written in three places.
 */

import type { MachinePluginStateMsg, PluginScopeLevelMsg } from "@cadre/protocol";
import { minPluginLevel, pluginLevelAtLeast, pluginLevelOf, truncatePluginAnchors, type PluginAnchors } from "@cadre/protocol";
import type { MachineRow } from "../store/context.js";
import type { SessionState } from "../store/store.js";
import { isUnderRoot, normalize } from "../fs/sandbox.js";
import { pluginAnchorState } from "../plugins/hostInstall.js";
import { pluginFrameEntry } from "../workbench/pluginFrames.js";
import { contributionScope, isPluginInstalled } from "../workbench/pluginScope.js";
import { registerPluginEditor, type PluginPaneRef } from "../workbench/pluginPane.js";
import { choosePluginTarget, type PluginTargetOption } from "./pluginTarget.js";

/** Why a contribution cannot be opened for some anchors, as one closed vocabulary. */
export type PluginUnavailableReason =
  | "not-installed"
  | "disabled-on-machine"
  | "machine-offline"
  | "machine-unknown"
  | "level-out-of-range"
  | "no-frame-bundle"
  | "daemon-too-old";

export type OpenOutcome = "opened" | "cancelled" | { refused: PluginUnavailableReason };

export interface PluginOpenAction {
  pluginId: string;
  contributionId: string;
  title: string;
}

/** A directory an entry point knows it may offer, when it knows better than the whole project list. */
export interface PluginProjectCandidate {
  machineId: string;
  machineName: string;
  workspacePath: string;
}

/** Injected so the resolver is testable without the VS Code service graph or the dialog. */
export interface OpenPluginDeps {
  store: { getState(): SessionState };
  open?(ref: PluginPaneRef & { title: string }, machineId: string): Promise<void>;
  choose?: typeof choosePluginTarget;
}

/** The levels a machine's daemon serves, with the two older wire shapes read back. */
export function machineSupportedLevels(
  machine: { supportedLevels?: PluginScopeLevelMsg[]; supportsProjectContext?: boolean } | undefined,
): PluginScopeLevelMsg[] {
  if (machine?.supportedLevels) return machine.supportedLevels;
  return machine?.supportsProjectContext ? ["project", "session"] : ["session"];
}

/**
 * Why `action` cannot be opened at `anchors` on their machine, or `undefined` when it can. The
 * anchors must name a machine: an `app` contribution has nothing to check here.
 */
export function contributionAvailability(state: SessionState, action: PluginOpenAction, anchors: PluginAnchors & { machineId: string }): PluginUnavailableReason | undefined {
  // The app layer first: not installed is the person's own answer and no machine can overrule it,
  // so it is read before anything a machine says (spec §3, D5). The frame document is *not* asked
  // for here as it was of the bundle table -- it lives in the machine's package now, so the question
  // is only answerable once the roster below has named the plugin.
  if (!isPluginInstalled(state.installedPlugins, action.pluginId)) return "not-installed";
  const machine = state.machines.get(anchors.machineId);
  if (!machine) return "machine-unknown";
  if (machine.online === false) return "machine-offline";
  const plugin = machine.plugins?.find((candidate) => candidate.manifest.id === action.pluginId);
  if (!plugin?.enabled || !plugin.manifest.contributions.some((c) => c.id === action.contributionId)) return "disabled-on-machine";
  // Declared and enabled, but nothing to open: the roster names no frame document for it (a service,
  // a theme). The document is the machine's package's, so this is asked of the roster, not of a table.
  if (pluginFrameEntry(plugin, action.contributionId) === undefined) return "no-frame-bundle";
  const level = pluginLevelOf(anchors);
  if (level === undefined) return "level-out-of-range";
  if (!machineSupportedLevels(machine).includes(level)) return "daemon-too-old";
  return undefined;
}

function pluginOn(machine: MachineRow | undefined, pluginId: string): MachinePluginStateMsg | undefined {
  return machine?.plugins?.find((candidate) => candidate.manifest.id === pluginId);
}

/**
 * Every (machine, directory) `action` could be opened in: the given candidates, else every
 * registered project, narrowed to `machineId` when one is known, and to what is available now.
 */
function projectCandidates(state: SessionState, action: PluginOpenAction, machineId: string | undefined, given: PluginProjectCandidate[] | undefined): PluginProjectCandidate[] {
  const all = given ?? [...state.projects.values()].map((project) => ({
    machineId: project.machineId,
    machineName: state.machines.get(project.machineId)?.name || project.machineId,
    workspacePath: normalize(project.path),
  }));
  return all.filter((candidate) => (machineId === undefined || candidate.machineId === machineId)
    && contributionAvailability(state, action, { machineId: candidate.machineId, workspacePath: candidate.workspacePath }) === undefined);
}

const candidateKey = (candidate: PluginProjectCandidate) => JSON.stringify([candidate.machineId, candidate.workspacePath]);

/** Registered project subdirectories and chat directories are known workspaces. The daemon authorizes filesystem access. */
function projectStillKnown(state: SessionState, machineId: string, workspacePath: string): boolean {
  const path = normalize(workspacePath);
  return [...state.projects.values()].some((project) => project.machineId === machineId && isUnderRoot(project.path, path))
    || [...state.sessions.values()].some((session) => session.machineId === machineId && session.cwd.trim() !== "" && normalize(session.cwd) === path);
}

/**
 * Open `action` for whatever anchors the entry point stands on. See the module header.
 *
 * `opts.projects` lets an entry point that knows its own directories (the sidebar's active project
 * and its checkouts) hand them over instead of the whole project list. `opts.stillWanted` is the
 * entry point's own staleness rule, asked once more after every `await`: the sidebar says no when
 * the reader has selected another project meanwhile.
 */
export async function openPlugin(
  deps: OpenPluginDeps,
  action: PluginOpenAction,
  known: PluginAnchors,
  opts: { contextId?: string; projects?: PluginProjectCandidate[]; stillWanted?: (state: SessionState) => boolean } = {},
): Promise<OpenOutcome> {
  if (action.pluginId === "cadre.gear-zero-sync" && action.contributionId === "cadre.gear-zero-sync.help") {
    action = { ...action, pluginId: "cadre.gear-zero-help", contributionId: "cadre.gear-zero-help.editor", title: "Gear Zero Assistant" };
  }
  const initial = deps.store.getState();
  const contextId = opts.contextId ?? initial.active.contextId;
  const level = pluginLevelOf(known);
  if (level === undefined) return { refused: "level-out-of-range" };

  // The scope comes from a machine's roster: the known machine's, else any online machine that
  // has the plugin (an entry point standing at `app` knows no machine yet).
  const rosterMachine = known.machineId ? initial.machines.get(known.machineId)
    : [...initial.machines.values()].find((machine) => machine.online !== false && pluginOn(machine, action.pluginId));
  const plugin = pluginOn(rosterMachine, action.pluginId);
  const scope = plugin ? contributionScope(plugin.manifest, action.contributionId) : undefined;
  if (!scope) {
    if (!known.machineId) return { refused: "level-out-of-range" };
    return { refused: contributionAvailability(initial, action, { ...known, machineId: known.machineId }) ?? "level-out-of-range" };
  }

  let anchors: PluginAnchors;
  if (pluginLevelAtLeast(level, scope.min)) {
    anchors = truncatePluginAnchors(known, minPluginLevel(level, scope.max));
  } else if (scope.min === "project") {
    const candidates = projectCandidates(initial, action, known.machineId, opts.projects);
    if (candidates.length === 0) return { refused: "level-out-of-range" };
    let picked = candidates.length === 1 ? candidateKey(candidates[0]!) : undefined;
    if (picked === undefined) {
      const options: PluginTargetOption[] = candidates.map((candidate) => ({ key: candidateKey(candidate), title: candidate.machineName, subtitle: candidate.workspacePath }));
      picked = await (deps.choose ?? choosePluginTarget)({ link: "project", pluginTitle: action.title, options, contextId });
      if (picked === undefined) return "cancelled";
    }
    const chosen = candidates.find((candidate) => candidateKey(candidate) === picked);
    if (!chosen) return "cancelled";
    anchors = { machineId: chosen.machineId, workspacePath: chosen.workspacePath };
  } else {
    // A contribution needing a chat it was not given: nothing bundled asks for this, and a chat
    // picker with no directory to scope it to would offer every chat everywhere.
    return { refused: "level-out-of-range" };
  }

  // The pane is registered lazily; that import is the last `await` before the tab exists.
  const open = deps.open ?? await (async (): Promise<NonNullable<OpenPluginDeps["open"]>> => {
    const api = await registerPluginEditor();
    return (ref, machineId) => api.open(ref, machineId, ref.title);
  })();
  // Everything below runs after an `await` may have happened: read the store again.
  const state = deps.store.getState();
  if (state.active.contextId !== contextId || opts.stillWanted?.(state) === false) return "cancelled";
  if (anchors.machineId === undefined) return { refused: "level-out-of-range" }; // no `app` editors exist yet
  const machineId = anchors.machineId;
  // Opening from an ended chat must not create a tab that is already terminal. Keep the chat's
  // authoritative directory, with project permissions, and re-check after lazy pane registration.
  if (anchors.sessionId && pluginAnchorState(state, anchors).session === "ended") {
    const cwd = state.sessions.get(anchors.sessionId)?.cwd;
    if (!cwd?.trim() || !pluginLevelAtLeast("project", scope.min)) return { refused: "level-out-of-range" };
    anchors = { machineId, workspacePath: cwd };
  }
  if (pluginLevelOf(anchors) === "project") anchors = { ...anchors, workspacePath: normalize(anchors.workspacePath!) };
  const refused = contributionAvailability(state, action, { ...anchors, machineId });
  if (refused) return { refused };
  if (pluginLevelOf(anchors) === "project" && !projectStillKnown(state, machineId, anchors.workspacePath!)) return "cancelled";
  const machine = state.machines.get(machineId);
  const scopeLabel = anchors.workspacePath ? `${machine?.name || machineId} · ${anchors.workspacePath}` : undefined;
  await open({ pluginId: action.pluginId, contributionId: action.contributionId, ...anchors, contextId, scopeLabel, title: action.title }, machineId);
  return "opened";
}
