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

export interface PluginWidgetViewport {
  width: number;
  height: number;
}

export const WIDGET_WIDTH = 200;
export const WIDGET_HEIGHT = 236;
const DEFAULT_RIGHT = 24;
/** Clears the composer toolbar while keeping the pet near its bottom-right anchor. */
const DEFAULT_BOTTOM = 96;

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

function between(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/** Where the box lands, kept fully inside the viewport whatever an older stored offset says. */
export function widgetPlacement(
  prefs: Pick<PluginWidgetPrefs, "dx" | "dy">,
  viewport: PluginWidgetViewport,
): { right: number; bottom: number } {
  const maxRight = Math.max(0, viewport.width - WIDGET_WIDTH);
  const maxBottom = Math.max(0, viewport.height - WIDGET_HEIGHT);
  return {
    right: between(DEFAULT_RIGHT - prefs.dx, 0, maxRight),
    bottom: between(DEFAULT_BOTTOM - prefs.dy, 0, maxBottom),
  };
}

/** A window too small to keep the widget above the composer shows no widget until it grows again. */
export function widgetFits(viewport: PluginWidgetViewport): boolean {
  return viewport.width >= WIDGET_WIDTH && viewport.height >= WIDGET_HEIGHT + DEFAULT_BOTTOM;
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

export function movePluginWidget(
  pluginId: string,
  contributionId: string,
  dx: number,
  dy: number,
  viewport: PluginWidgetViewport,
): void {
  const k = key(pluginId, contributionId);
  const current = pluginWidgetPrefs(pluginId, contributionId);
  const maxRight = Math.max(0, viewport.width - WIDGET_WIDTH);
  const maxBottom = Math.max(0, viewport.height - WIDGET_HEIGHT);
  const currentDx = between(current.dx, DEFAULT_RIGHT - maxRight, DEFAULT_RIGHT);
  const currentDy = between(current.dy, DEFAULT_BOTTOM - maxBottom, DEFAULT_BOTTOM);
  const moveX = clamp(dx);
  const moveY = clamp(dy);
  save({
    ...load(),
    [k]: {
      ...current,
      dx: moveX === 0 ? current.dx : between(currentDx + moveX, DEFAULT_RIGHT - maxRight, DEFAULT_RIGHT),
      dy: moveY === 0 ? current.dy : between(currentDy + moveY, DEFAULT_BOTTOM - maxBottom, DEFAULT_BOTTOM),
    },
  });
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
