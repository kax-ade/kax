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
/**
 * The box at its tallest: the sprite stage plus room for a speech bubble above it. The frame is
 * opaque to the page's hit-testing, so this is also how much of the page a widget can cover -- which
 * is why the box is not always this tall: see {@link setPluginWidgetExtent}.
 */
export const WIDGET_HEIGHT = 236;
/** The box at its shortest: the sprite stage alone, which is what shows when no bubble is up. */
export const WIDGET_MIN_HEIGHT = 160;
const DEFAULT_RIGHT = 24;
/** Clears the composer toolbar while keeping the pet near its bottom-right anchor. */
const DEFAULT_BOTTOM = 96;

const STORAGE_KEY = "cadre.pluginWidgets";
/** Farther than any screen; a corrupt or hostile value cannot park a widget off in the distance. */
const MAX_OFFSET = 20_000;

const DEFAULT: PluginWidgetPrefs = { hidden: false, dx: 0, dy: 0 };

let cache: Record<string, PluginWidgetPrefs> | undefined;
/** Per widget, the height its frame last reported. Not persisted: a fresh frame reports again. */
const extents = new Map<string, number>();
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

/**
 * The frame says how tall it is drawn right now; the box follows, within
 * [{@link WIDGET_MIN_HEIGHT}, {@link WIDGET_HEIGHT}]. Clamped because the frame is not trusted to
 * size the page's hit-target: it can only say how much of the room it was given it is using.
 */
export function setPluginWidgetExtent(pluginId: string, contributionId: string, height: unknown): void {
  const k = key(pluginId, contributionId);
  const next = typeof height === "number" && Number.isFinite(height)
    ? between(Math.ceil(height), WIDGET_MIN_HEIGHT, WIDGET_HEIGHT)
    : WIDGET_HEIGHT;
  if (extents.get(k) === next) return;
  extents.set(k, next);
  for (const listener of [...listeners]) listener();
}

/** The box height for this widget: what its frame reported, or the full height until it does. */
export function pluginWidgetExtent(pluginId: string, contributionId: string): number {
  return extents.get(key(pluginId, contributionId)) ?? WIDGET_HEIGHT;
}

export function resetPluginWidgetPrefsForTest(): void {
  cache = undefined;
  extents.clear();
  try {
    globalThis.localStorage?.removeItem(STORAGE_KEY);
  } catch {
    // nothing to clear
  }
}
