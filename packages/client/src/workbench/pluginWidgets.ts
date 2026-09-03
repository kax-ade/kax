/**
 * Where each plugin widget sits and whether it is showing -- a per-viewer preference, persisted in
 * this browser and nowhere else. A widget is *enabled* by the machine's roster (`pluginRegistry.ts`)
 * and *shown* by this; both must say yes for `PluginWidgetLayer` to mount it. Hiding is not
 * disabling: the plugin stays on and its menu item stays offered, so showing it again is one click.
 */

export interface PluginWidgetPrefs {
  hidden: boolean;
  /** Offset from the widget's default anchor (the bottom-right corner), in CSS px. */
  dx: number;
  dy: number;
}

const STORAGE_KEY = "cadre.pluginWidgets";
/** Farther than any screen; a corrupt or hostile value cannot park a widget off in the distance. */
const MAX_OFFSET = 20_000;

const DEFAULT: PluginWidgetPrefs = { hidden: false, dx: 0, dy: 0 };

let cache: Record<string, PluginWidgetPrefs> | undefined;
const listeners = new Set<() => void>();

/** A JSON tuple rather than a joined string: two ids with a separator in them cannot alias. */
function key(pluginId: string, contributionId: string): string {
  return JSON.stringify([pluginId, contributionId]);
}

function clamp(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(-MAX_OFFSET, Math.min(MAX_OFFSET, value)) : 0;
}

function load(): Record<string, PluginWidgetPrefs> {
  if (cache) return cache;
  cache = {};
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : undefined;
    if (typeof parsed === "object" && parsed !== null) {
      for (const [k, v] of Object.entries(parsed as Record<string, Partial<PluginWidgetPrefs>>)) {
        if (typeof v !== "object" || v === null) continue;
        cache[k] = { hidden: v.hidden === true, dx: clamp(v.dx), dy: clamp(v.dy) };
      }
    }
  } catch {
    // Unreadable storage or a malformed document: every widget is at its default.
  }
  return cache;
}

function save(next: Record<string, PluginWidgetPrefs>): void {
  cache = next;
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage full or unavailable: the preference lives for this page only.
  }
  for (const listener of [...listeners]) listener();
}

export function pluginWidgetPrefs(pluginId: string, contributionId: string): PluginWidgetPrefs {
  return load()[key(pluginId, contributionId)] ?? DEFAULT;
}

export function setPluginWidgetHidden(pluginId: string, contributionId: string, hidden: boolean): void {
  const k = key(pluginId, contributionId);
  const current = pluginWidgetPrefs(pluginId, contributionId);
  if (current.hidden === hidden) return;
  save({ ...load(), [k]: { ...current, hidden } });
}

export function movePluginWidget(pluginId: string, contributionId: string, dx: number, dy: number): void {
  const k = key(pluginId, contributionId);
  const current = pluginWidgetPrefs(pluginId, contributionId);
  save({ ...load(), [k]: { ...current, dx: clamp(current.dx + clamp(dx)), dy: clamp(current.dy + clamp(dy)) } });
}

/** Told after any preference changes; the listener re-reads what it cares about. */
export function onPluginWidgetPrefsChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetPluginWidgetPrefsForTest(): void {
  cache = undefined;
  try {
    globalThis.localStorage?.removeItem(STORAGE_KEY);
  } catch {
    // nothing to clear
  }
}
