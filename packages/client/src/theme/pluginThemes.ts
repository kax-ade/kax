import type { PluginContributionThemeMsg, PluginManifestMsg } from "@cadre/protocol";
import { bundledPluginManifests } from "../workbench/pluginFrames.js";
import { isPluginInstalled, type InstalledPlugins } from "../workbench/pluginScope.js";
import { AVAILABLE_FONTS } from "./fonts.js";
import { safeDecodeTheme, type Theme, type ThemeFontsSpec } from "./schema.js";

/**
 * The client-side id of a plugin's theme contribution.
 *
 * Contribution ids follow `<pluginId>.<name>` (`cadre.asset-studio.editor`, `cadre.zero-theme.zero`), and
 * `ThemeSchema.id` is kebab-case only -- a rule a user's own theme files are held to, and not one
 * worth loosening for a plugin. So the dot becomes a dash: `cadre.zero-theme.zero` is the theme
 * `cadre-zero-theme-zero`. The plugin id stays in the name by convention, which is what keeps two plugins'
 * themes apart without a registry.
 */
export function pluginThemeId(contributionId: string): string {
  return contributionId.toLowerCase().replace(/[^a-z0-9-]/g, "-");
}

/**
 * Only families this build bundles, per role. A manifest naming a font the client does not ship
 * would otherwise write a bare family name into `--font-body` and reach whatever the system has
 * under that name -- `resolveFonts` emits no fallback stack. Unknown names are dropped, not failed:
 * the palette is still the theme, the type is a recommendation.
 */
function knownFonts(fonts: PluginContributionThemeMsg["fonts"]): ThemeFontsSpec | undefined {
  if (!fonts) return undefined;
  const out: ThemeFontsSpec = {};
  if (fonts.display && AVAILABLE_FONTS.display.includes(fonts.display)) out.display = fonts.display;
  if (fonts.body && AVAILABLE_FONTS.body.includes(fonts.body)) out.body = fonts.body;
  if (fonts.mono && AVAILABLE_FONTS.mono.includes(fonts.mono)) out.mono = fonts.mono;
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * One `theme` contribution as a client `Theme`, or `undefined` when it does not decode.
 *
 * Near-identity by design: the protocol's palette uses the client's field names so there is no
 * mapping table to drift. The author is the plugin, and the result still goes through
 * `safeDecodeTheme` -- the protocol already validated the shape, but the client's schema is the one
 * `resolveTheme` trusts, and a mismatch between the two should be a warning here rather than a
 * throw in the render path.
 */
export function pluginThemeOf(
  pluginId: string,
  contribution: PluginContributionThemeMsg,
  onWarn: (message: string) => void = (message) => console.warn(message),
): Theme | undefined {
  const fonts = knownFonts(contribution.fonts);
  const candidate = {
    id: pluginThemeId(contribution.id),
    name: contribution.name,
    author: pluginId,
    radius: contribution.radius,
    density: contribution.density,
    light: contribution.light,
    dark: contribution.dark,
    ...(fonts ? { fonts } : {}),
    ...(contribution.surface ? { surface: contribution.surface } : {}),
  };
  const result = safeDecodeTheme(candidate);
  if (!result.success) {
    onWarn(`Theme "${contribution.id}" from plugin "${pluginId}": ${result.error.issues[0]?.message ?? "invalid shape"}, skipped`);
    return undefined;
  }
  return result.data;
}

/**
 * Every `theme` contribution of every **installed** plugin this build ships, in manifest order. A
 * theme is `app`-level: the manifest is this build's own copy and the app-wide installed set is the
 * whole of its enablement -- no machine's roster has a say, and the picker works with no daemon in
 * reach. A plugin that is bundled but not installed contributes nothing, so its theme leaves the
 * Appearance picker the moment it is uninstalled and comes back the moment it is installed again.
 * `manifests` is a parameter for the tests; production reads the bundled table.
 */
export function pluginThemes(installed: InstalledPlugins, manifests: readonly PluginManifestMsg[] = bundledPluginManifests()): Theme[] {
  const out: Theme[] = [];
  for (const manifest of manifests) {
    if (!isPluginInstalled(installed, manifest.id)) continue;
    for (const contribution of manifest.contributions) {
      if (contribution.kind !== "theme") continue;
      const theme = pluginThemeOf(manifest.id, contribution);
      if (theme) out.push(theme);
    }
  }
  return out;
}
