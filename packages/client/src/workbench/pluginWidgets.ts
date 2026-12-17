/**
 * Where each plugin widget sits and whether it is showing -- a per-viewer preference. A widget is
 * *installed* by the app-wide set (`pluginScope.ts`) and *shown* by this; both must say yes for
 * `PluginWidgetLayer` to mount it. Hiding is not uninstalling: the plugin stays installed and its
 * menu item stays offered, so showing it again is one click.
 *
 * Persistence is a seam, not a `localStorage` key: the workbench may not read the store, so the
 * app installs a {@link PluginWidgetStorage} over `Settings.pluginWidgets` at boot
 * (`hostInstall.ts`), and a page with none installed keeps the preferences for its own lifetime.
 */

import { migratedPluginWidgetKey } from "../plugins/builtinPluginIds.js";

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

/** Farther than any screen; a corrupt or hostile value cannot park a widget off in the distance. */
const MAX_OFFSET = 20_000;

const DEFAULT: PluginWidgetPrefs = { hidden: false, dx: 0, dy: 0 };

/** Where the preferences live between page loads. `read` may hand back anything a document held. */
export interface PluginWidgetStorage {
  read(): unknown;
  write(next: Record<string, PluginWidgetPrefs>): void;
}

let storage: PluginWidgetStorage | undefined;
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

/**
 * A stored document as preferences: every entry validated, a bad entry costs that entry, and a key
 * naming a built-in by the flat id it shipped with read under the namespaced one it took
 * (`plugins/builtinPluginIds.ts`). Without that last part, upgrading un-hides a widget the person
 * hid and returns a moved one to its default corner.
 *
 * A document can hold **both** spellings of one widget -- a downgrade and back writes that -- and
 * they collapse onto one key. The namespaced entry wins, whichever order the document lists them
 * in: the same "the new name wins" rule the daemon's own migration follows, rather than an answer
 * that depends on property order.
 */
export function readPluginWidgetPrefs(value: unknown): Record<string, PluginWidgetPrefs> {
  const out: Record<string, PluginWidgetPrefs> = {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) return out;
  const document = value as Record<string, Partial<PluginWidgetPrefs> | null>;
  for (const [k, v] of Object.entries(document)) {
    if (typeof v !== "object" || v === null) continue;
    const key = migratedPluginWidgetKey(k);
    // The flat entry is dropped only when the namespaced one is really there *and* usable; a
    // malformed namespaced entry is no entry, and losing both would be worse than keeping the old.
    if (key !== k) {
      const already = document[key];
      if (typeof already === "object" && already !== null) continue;
    }
    out[key] = { hidden: v.hidden === true, dx: clamp(v.dx), dy: clamp(v.dy) };
  }
  return out;
}

/**
 * Install the persistence seam. Replaces the cache with what the storage holds and tells every
 * listener, so a widget mounted before boot finished reads its stored place. Returns the uninstall.
 */
export function installPluginWidgetStorage(next: PluginWidgetStorage): () => void {
  storage = next;
  cache = undefined;
  for (const listener of [...listeners]) listener();
  return () => {
    if (storage === next) storage = undefined;
  };
}

function load(): Record<string, PluginWidgetPrefs> {
  if (cache) return cache;
  try {
    cache = readPluginWidgetPrefs(storage?.read());
  } catch {
    // Unreadable storage: every widget is at its default.
    cache = {};
  }
  return cache;
}

function save(next: Record<string, PluginWidgetPrefs>): void {
  cache = next;
  try {
    storage?.write(next);
  } catch {
    // Storage unavailable: the preference lives for this page only.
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
  save({ ...load(), [k]: movedWidgetPrefs(current, dx, dy, viewport) });
}

/** Shared with the native widget, which saves only on release. */
export function movedWidgetPrefs(
  current: PluginWidgetPrefs,
  dx: number,
  dy: number,
  viewport: PluginWidgetViewport,
): PluginWidgetPrefs {
  const maxRight = Math.max(0, viewport.width - WIDGET_WIDTH);
  const maxBottom = Math.max(0, viewport.height - WIDGET_HEIGHT);
  const currentDx = between(current.dx, DEFAULT_RIGHT - maxRight, DEFAULT_RIGHT);
  const currentDy = between(current.dy, DEFAULT_BOTTOM - maxBottom, DEFAULT_BOTTOM);
  const moveX = clamp(dx);
  const moveY = clamp(dy);
  return {
    ...current,
    dx: moveX === 0 ? current.dx : between(currentDx + moveX, DEFAULT_RIGHT - maxRight, DEFAULT_RIGHT),
    dy: moveY === 0 ? current.dy : between(currentDy + moveY, DEFAULT_BOTTOM - maxBottom, DEFAULT_BOTTOM),
  };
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
  storage = undefined;
  extents.clear();
}
