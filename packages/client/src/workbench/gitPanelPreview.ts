import type { PluginPanelDocumentMsg } from "@cadre/protocol/plugin-panel";
import type { PluginHostRuntime } from "../plugins/hostRuntime.js";
import type { PluginFrameTarget } from "./pluginPane.js";

const TTL_MS = 60_000;
const LIMIT = 16;
const caches = new WeakMap<PluginHostRuntime, Map<string, { document: PluginPanelDocumentMsg; expires: number }>>();

/** Keep only a view of the local chat. A preview never retains a frame or its action callbacks. */
export function gitPanelPreview(runtime: PluginHostRuntime | undefined, target: PluginFrameTarget, version: string) {
  if (runtime === undefined || target.contextId !== "local" || target.machineId === undefined ||
    target.sessionId === undefined || (target.rosterMachineId ?? target.machineId) !== target.machineId ||
    target.pluginId !== "cadre.git-panel" || target.contributionId !== "cadre.git-panel.summary") return undefined;
  let cache = caches.get(runtime);
  if (!cache) caches.set(runtime, cache = new Map());
  const entries = cache;
  const key = JSON.stringify([target.machineId, target.sessionId, target.workspacePath, version]);
  return {
    get() {
      const entry = entries.get(key);
      if (entry === undefined) return undefined;
      entries.delete(key);
      if (entry.expires <= performance.now()) return undefined;
      entries.set(key, entry);
      return entry;
    },
    clear: () => entries.delete(key),
    set(document: PluginPanelDocumentMsg) {
      entries.delete(key);
      if (document.blocks.length === 0) return;
      entries.set(key, { document, expires: performance.now() + TTL_MS });
      if (entries.size > LIMIT) entries.delete(entries.keys().next().value!);
    },
  };
}

/** This is the bundled Git panel's initial loading document, before any fresh rows arrive. */
export function isGitPanelLoading(document: PluginPanelDocumentMsg): boolean {
  const block = document.blocks[0];
  const empty = block?.kind === "group" ? block.sections[0]?.empty : undefined;
  return document.blocks.length === 1 && typeof empty === "object" && empty.message === "summary.git.loading";
}
