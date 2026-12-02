import { AGENT_PROVIDER_CONTRACT, type PluginManifestMsg } from "./plugins.js";
import type { Vendor } from "./primitives.js";
import { PROVIDER_IDS, PROVIDERS } from "./providers.js";

/**
 * # The built-in provider plugins
 *
 * Claude, Codex and Gemini as plugin packages (spec 2026-10-15 "Built-in provider plugins"): each a
 * manifest-only package `cadre.<vendor>` with one `agentProvider` contribution whose descriptor is
 * the vendor's row of {@link PROVIDERS}.
 *
 * **Generated, not hand-written.** `pnpm --filter @cadre/protocol generate` writes each manifest to
 * `schema/generated/provider-plugins/<vendor>.json`, and the daemon embeds those bytes
 * (`crates/cadred/src/plugins/builtin_providers.rs`). `PROVIDERS` stays the one place a
 * provider fact is written this stage, because the daemon's own behaviour still reads the compiled
 * table; a package copy that could drift from it would be a second answer to the same question.
 */

/** The package version of every built-in provider plugin. Bumped when a manifest's shape changes. */
export const BUILTIN_PROVIDER_PLUGIN_VERSION = "1.0.0";

/** `cadre.claude`, `cadre.codex`, `cadre.gemini`. */
export const builtinProviderPluginId = (vendor: Vendor): string => `cadre.${vendor}`;

/** Whether `pluginId` is one of the built-in provider plugins. */
export const isBuiltinProviderPlugin = (pluginId: string): boolean =>
  PROVIDER_IDS.some((vendor) => builtinProviderPluginId(vendor) === pluginId);

const DESCRIPTIONS: Record<Vendor, string> = {
  claude: "Run Claude Code chats on this machine, and read the sessions it starts in a terminal.",
  codex: "Run Codex chats on this machine, and read the sessions it starts in a terminal.",
  gemini: "Run Antigravity CLI chats on this machine. Experimental.",
};

/** The manifest of `vendor`'s built-in provider plugin. */
export const builtinProviderManifest = (vendor: Vendor): PluginManifestMsg => {
  const provider = PROVIDERS[vendor];
  return {
    id: builtinProviderPluginId(vendor),
    name: provider.label,
    version: BUILTIN_PROVIDER_PLUGIN_VERSION,
    engines: { cadre: ">=0.2.0" },
    description: DESCRIPTIONS[vendor],
    permissions: [],
    contributions: [
      {
        kind: "agentProvider",
        id: `${builtinProviderPluginId(vendor)}.provider`,
        version: `^${AGENT_PROVIDER_CONTRACT.version}`,
        provider,
      },
    ],
  };
};

/** Every built-in provider plugin's manifest, in {@link PROVIDER_IDS} order. */
export const builtinProviderManifests = (): PluginManifestMsg[] => PROVIDER_IDS.map(builtinProviderManifest);
