/**
 * The flat ids the built-in plugins shipped with, and the namespaced ones they took when the
 * registry made a publisher prefix mean something (spec 2026-09-08 §1.3).
 *
 * The daemon migrates its own half -- the enable set, each plugin's settings and secrets -- in
 * `crate::paths::migrate_plugin_ids`. This is the client's half, and it exists because the app-wide
 * *installed* record is not the daemon's: it lives in this app's config document, so nothing on the
 * machine side can rename it. A stored id that is not renamed here is an id no roster answers to,
 * and the effect is not a missing name in a list -- every plugin the person had installed silently
 * stops being offered.
 *
 * Deliberately a plain table rather than something derived from the roster: the roster only ever
 * carries the *new* ids, so there would be nothing left to derive the old ones from.
 */

/** Old id -> new id, for every plugin this app ships. */
export const BUILTIN_PLUGIN_ID_RENAMES: Readonly<Record<string, string>> = Object.freeze({
  "3d-previewer": "cadre.3d-previewer",
  "asset-studio": "cadre.asset-studio",
  "desktop-pet": "cadre.desktop-pet",
  "gear-zero-assets": "cadre.gear-zero-assets",
  "gear-zero-help": "cadre.gear-zero-help",
  "game-export": "cadre.game-export",
  "gear-zero-sync": "cadre.gear-zero-sync",
  "godot-play": "cadre.godot-play",
  "game-preview": "cadre.game-preview",
  "ui-studio": "cadre.ui-studio",
  "zero-theme": "cadre.zero-theme",
});

/** A stored plugin id as this build knows it. Anything not a renamed built-in is returned as it came. */
export function migratedPluginId(id: string): string {
  return BUILTIN_PLUGIN_ID_RENAMES[id] ?? id;
}

/**
 * A stored contribution id of `pluginId` (its *stored*, possibly flat, plugin id) as this build
 * knows it. Only the plugin prefix moved -- `asset-studio.editor` becomes `cadre.asset-studio.editor`
 * -- so the local suffix is kept and a contribution id without that prefix is returned as it came.
 */
export function migratedContributionId(pluginId: string, contributionId: string): string {
  const migrated = migratedPluginId(pluginId);
  if (migrated === pluginId || !contributionId.startsWith(`${pluginId}.`)) return contributionId;
  return `${migrated}${contributionId.slice(pluginId.length)}`;
}

/**
 * The client-side theme ids the rename moved, old -> new.
 *
 * `theme/pluginThemes.ts` derives a theme's id from its contribution id by turning every character
 * outside `[a-z0-9-]` into a dash, so `zero-theme.zero` was `zero-theme-zero` and is now
 * `cadre-zero-theme-zero`. That id is *persisted* as `Settings.themeId`, so without this the one
 * person using the Zero theme is silently moved to another one on upgrade.
 *
 * Spelled out rather than derived by prefix, because a prefix rule would also rewrite a **user's**
 * own theme file that happens to be called `zero-theme-something`. Every built-in `theme`
 * contribution belongs here; today `zero-theme.zero` is the only one.
 */
export const BUILTIN_PLUGIN_THEME_ID_RENAMES: Readonly<Record<string, string>> = Object.freeze({
  "zero-theme-zero": "cadre-zero-theme-zero",
});

/** A stored `Settings.themeId` as this build knows it. */
export function migratedPluginThemeId(themeId: string): string {
  return BUILTIN_PLUGIN_THEME_ID_RENAMES[themeId] ?? themeId;
}

/**
 * A stored `[pluginId, contributionId]` key (`workbench/pluginWidgets.ts`) with both halves
 * migrated. A contribution id keeps its local suffix, so `desktop-pet.widget` becomes
 * `cadre.desktop-pet.widget` -- read off the plugin half rather than renamed on its own, because
 * only the prefix moved.
 *
 * Returns the key unchanged when it is not a two-string JSON tuple: an unrecognised key is one this
 * build did not write, and rewriting it would be a guess.
 */
export function migratedPluginWidgetKey(key: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(key);
  } catch {
    return key;
  }
  if (!Array.isArray(parsed) || parsed.length !== 2) return key;
  const [pluginId, contributionId] = parsed;
  if (typeof pluginId !== "string" || typeof contributionId !== "string") return key;
  const migrated = migratedPluginId(pluginId);
  if (migrated === pluginId) return key;
  return JSON.stringify([migrated, migratedContributionId(pluginId, contributionId)]);
}
