/** Keep a tab open until its latest private draft has committed in the host. */
import { pluginScopeKey, type PluginScope } from "./pluginContext.js";
type Tab = PluginScope & { machineId: string; pluginId: string; contributionId: string };
type Frame = Tab & { instanceId: string };
type Save = { instanceId: string; id: string; failed: boolean; settled: Promise<void>; resolve(): void; cleanup(): void };
const saves = new Map<string, Save>();
const listeners = new Set<() => void>();
let sequence = 0;
const key = (ref: Tab) => JSON.stringify([pluginScopeKey(ref), ref.pluginId, ref.contributionId]);
const changed = () => { for (const listener of listeners) listener(); };

export function pluginSaveDirty(ref: Tab): boolean { return saves.has(key(ref)); }
export function onPluginSaveChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function beginPluginSave(ref: Frame, registerCleanup: (callback: () => void) => () => void): string {
  const tab = key(ref), previous = saves.get(tab);
  previous?.cleanup();
  previous?.resolve();
  let resolve!: () => void;
  const settled = new Promise<void>((done) => { resolve = done; });
  const id = String(++sequence);
  const cleanup = registerCleanup(() => {
    const current = saves.get(tab);
    if (current?.instanceId !== ref.instanceId) return;
    // Revocation is not a successful save. Keep the dirty guard for the replacement input.
    current.failed = true;
    current.resolve();
    changed();
  });
  saves.set(tab, { instanceId: ref.instanceId, id, failed: false, settled, resolve, cleanup });
  changed();
  return id;
}

export function finishPluginSave(ref: Frame, saveId: string, success: boolean): void {
  const tab = key(ref), current = saves.get(tab);
  if (!current || current.instanceId !== ref.instanceId || current.id !== saveId) return;
  if (success) { saves.delete(tab); current.cleanup(); }
  else current.failed = true;
  current.resolve();
  changed();
}

/** A native-confirmed editable export is also a durable copy if browser storage is unavailable. */
export function completePluginExport(ref: Frame): void {
  const current = saves.get(key(ref));
  if (current?.instanceId === ref.instanceId) finishPluginSave(ref, current.id, true);
}

export function discardPluginSave(ref: Tab): void {
  const current = saves.get(key(ref));
  if (!current) return;
  saves.delete(key(ref));
  current.cleanup();
  current.resolve();
  changed();
}

/** A failed autosave requires an explicit discard choice; downloads alone cannot prove durability. */
export async function confirmPluginClose(ref: Tab, confirmDiscard: () => Promise<boolean>): Promise<boolean> {
  if (await waitForPluginSave(ref)) return true;
  if (!(await confirmDiscard())) return false;
  discardPluginSave(ref);
  return true;
}

export async function waitForPluginSave(ref: Tab, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const current = saves.get(key(ref));
    if (!current) return true;
    if (current.failed || Date.now() >= deadline) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), deadline - Date.now()); });
    const settled = await Promise.race([current.settled.then(() => true), timeout]);
    clearTimeout(timer);
    if (!settled) return false;
    // A newer edit can replace the snapshot while close is waiting; only the latest one counts.
  }
}

/** VS Code hides and removes the old pane before setInput; wait before group navigation begins. */
export function guardPluginNavigation(
  group: { readonly activeEditor: unknown; openEditor(...args: unknown[]): unknown; openEditors(...args: unknown[]): unknown },
  savedTab: (input: unknown) => (Tab & { matches(other: unknown): boolean }) | undefined,
): () => void {
  const disposers: (() => void)[] = [];
  for (const method of ["openEditor", "openEditors"] as const) {
    const original = group[method], previous = Object.getOwnPropertyDescriptor(group, method);
    const guarded = async (...args: unknown[]) => {
      const next = method === "openEditors" && Array.isArray(args[0]) ? args[0][0]?.editor : args[0];
      const active = savedTab(group.activeEditor);
      if (active && !active.matches(next) && pluginSaveDirty(active) && !(await waitForPluginSave(active))) return undefined;
      return original.apply(group, args);
    };
    group[method] = guarded;
    disposers.push(() => {
      if (group[method] !== guarded) return;
      if (previous) Object.defineProperty(group, method, previous);
      else delete (group as Partial<typeof group>)[method];
    });
  }
  return () => { for (const dispose of disposers) dispose(); };
}
