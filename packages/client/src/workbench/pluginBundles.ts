/**
 * Where a plugin editor contribution's code is loaded from -- **a URL this build chose, never one
 * a manifest supplied.**
 *
 * # The manifest's `entry` is not a URL and must not become one
 *
 * `PluginContributionEditor.entry` (`packages/protocol/src/plugins.ts`) is "where the host loads a
 * UI contribution's code from, relative to the plugin's own bundle", and Asset Studio's says
 * `asset-studio.html`. It is tempting to hand that to `iframe.src`, and it would be the single worst
 * line in this feature: even a malformed local manifest could otherwise choose a URL loaded into
 * this page. `//evil.example/x.js` is a protocol-relative absolute URL that a naive
 * `/plugins/${entry}` join does not defuse, and even a fully sanitised same-origin path is a
 * manifest picking which of this build's files runs.
 *
 * So `entry` is not read here at all. A plugin's editor UI is something **this bundle ships**, and
 * this table is the whole of what it is willing to load: a fixed, hard-coded, same-origin URL per
 * (plugin, contribution) pair, with no interpolation of manifest data into it. A contribution
 * this build does not bundle gets no frame -- see `pluginPane.ts`'s `PluginFrameController`, which
 * treats an unbundled editor exactly as it treats a pending roster: nothing is built.
 *
 * # Why a URL rather than the `srcdoc` this replaced
 *
 * `srcdoc` was the right placeholder while there was nothing to load, and it is the wrong carrier
 * for a real bundle: the document would have to be a string in this module (so the UI could not be
 * a compiled entry point at all), and the inline `<script>` it needs is refused by
 * `script-src 'self'` in the packaged app's CSP (`src-tauri/tauri.conf.json`). A same-origin
 * document is served, parsed and cached by the browser like any other. Development has no shipped
 * CSP; packaged builds replace this path with the isolated loopback URL before creating a frame.
 *
 * The frame is still sandboxed to `allow-scripts` with **no** `allow-same-origin`, so "same-origin
 * URL" describes only where the bytes came from: the document that runs them has an opaque origin,
 * cannot read this page's DOM, storage, cookies or Tauri globals, and reaches the host through
 * exactly one transferred `MessagePort`.
 */

import { DESKTOP_PET_PLUGIN_ID, DESKTOP_PET_WIDGET_CONTRIBUTION } from "@cadre/desktop-pet-plugin/contract";
import { THREE_D_PREVIEWER_EDITOR_CONTRIBUTION, THREE_D_PREVIEWER_PLUGIN_ID } from "@cadre/3d-previewer-plugin/contract";
import { UI_STUDIO_EDITOR_CONTRIBUTION, UI_STUDIO_PLUGIN_ID } from "@cadre/ui-studio-plugin/contract";
import { GODOT_PLAY_EDITOR_CONTRIBUTION, GODOT_PLAY_PLUGIN_ID } from "@cadre/godot-play-plugin/contract";
import { ASSET_STUDIO_EDITOR_CONTRIBUTION, ASSET_STUDIO_PLUGIN_ID } from "../plugins/assetStudioContract.js";
import type { PluginManifestMsg, PluginPermission } from "@cadre/protocol";
import assetStudioManifest from "../../../../plugins/asset-studio/manifest.json" with { type: "json" };
import desktopPetManifest from "../../../../plugins/desktop-pet/manifest.json" with { type: "json" };
import uiStudioManifest from "../../../../plugins/ui-studio/manifest.json" with { type: "json" };
import threeDPreviewerManifest from "../../../../plugins/3d-previewer/manifest.json" with { type: "json" };
import godotPlayManifest from "../../../../plugins/godot-play/manifest.json" with { type: "json" };
import zeroThemeManifest from "../../../../plugins/zero-theme/manifest.json" with { type: "json" };
import gearZeroHelpManifest from "../../../../plugins/gear-zero-help/manifest.json" with { type: "json" };
import gearZeroSyncManifest from "../../../../plugins/gear-zero-sync/manifest.json" with { type: "json" };
import gearZeroAssetsManifest from "../../../../plugins/gear-zero-assets/manifest.json" with { type: "json" };

/**
 * The bundled Asset Studio editor document.
 *
 * Root-relative rather than bare (`asset-studio.html`), because the frame is created from a page
 * whose own URL varies -- `index.html` in the app, `scenarios.html` under the screenshot and e2e
 * harness -- and a relative URL would resolve against whichever of those is showing. Declared as
 * a rollup input in `vite.config.ts`, so it exists as a real document in both the desktop bundle
 * and the web build.
 */
export const ASSET_STUDIO_BUNDLE_URL = "/plugin-frames/asset-studio.html";
/** The bundled Desktop Pet widget document, built by the same config into the same directory. */
export const DESKTOP_PET_BUNDLE_URL = "/plugin-frames/desktop-pet.html";
/** The bundled UI Studio editor document: the host runtime plus the upstream design client. */
export const UI_STUDIO_BUNDLE_URL = "/plugin-frames/ui-studio.html";
/** Upstream PBRRender, hosted as a sandboxed editor and fed over the plugin byte bridge. */
export const THREE_D_PREVIEWER_BUNDLE_URL = "/plugin-frames/3d-previewer.html";
export const GODOT_PLAY_BUNDLE_URL = "/plugin-frames/godot-play.html";
export const GEAR_ZERO_SYNC_BUNDLE_URL = "/plugin-frames/gear-zero-sync.html";
export const GEAR_ZERO_DELIVERY_BUNDLE_URL = "/plugin-frames/gear-zero-delivery.html";
export const GEAR_ZERO_HELP_BUNDLE_URL = "/plugin-frames/gear-zero-help.html";
export const GEAR_ZERO_ASSETS_BUNDLE_URL = "/plugin-frames/gear-zero-assets.html";
/** Every frame document this build ships; `pluginAssetOrigin.ts` fetches each once at boot. */
export const PLUGIN_BUNDLE_URLS: readonly string[] = [
  GEAR_ZERO_ASSETS_BUNDLE_URL,
  GEAR_ZERO_SYNC_BUNDLE_URL,
  GEAR_ZERO_HELP_BUNDLE_URL,
  GEAR_ZERO_DELIVERY_BUNDLE_URL,
  ASSET_STUDIO_BUNDLE_URL, DESKTOP_PET_BUNDLE_URL, UI_STUDIO_BUNDLE_URL, THREE_D_PREVIEWER_BUNDLE_URL, GODOT_PLAY_BUNDLE_URL,
];

/**
 * Every editor or widget contribution this build ships a bundle for. A `Map` with literal keys and literal
 * values: nothing is computed, so there is no input to this table at all.
 */
const BUNDLES = new Map<string, string>([
  ["gear-zero-assets gear-zero-assets.editor", GEAR_ZERO_ASSETS_BUNDLE_URL],
  ["gear-zero-sync gear-zero-sync.editor", GEAR_ZERO_SYNC_BUNDLE_URL],
  ["gear-zero-help gear-zero-help.editor", GEAR_ZERO_HELP_BUNDLE_URL],
  ["gear-zero-help gear-zero-help.delivery", GEAR_ZERO_DELIVERY_BUNDLE_URL],
  [`${GODOT_PLAY_PLUGIN_ID} ${GODOT_PLAY_EDITOR_CONTRIBUTION}`, GODOT_PLAY_BUNDLE_URL],
  [`${ASSET_STUDIO_PLUGIN_ID} ${ASSET_STUDIO_EDITOR_CONTRIBUTION}`, ASSET_STUDIO_BUNDLE_URL],
  [`${DESKTOP_PET_PLUGIN_ID} ${DESKTOP_PET_WIDGET_CONTRIBUTION}`, DESKTOP_PET_BUNDLE_URL],
  [`${UI_STUDIO_PLUGIN_ID} ${UI_STUDIO_EDITOR_CONTRIBUTION}`, UI_STUDIO_BUNDLE_URL],
  [`${THREE_D_PREVIEWER_PLUGIN_ID} ${THREE_D_PREVIEWER_EDITOR_CONTRIBUTION}`, THREE_D_PREVIEWER_BUNDLE_URL],
]);

/**
 * The manifests this build ships frames for -- the same `manifest.json` files the daemon embeds
 * (`crates/cadred/src/plugins.rs::bundled_manifests`), so the two cannot describe a plugin
 * differently. Two things read this rather than the roster: an `app`-level plugin, which has a
 * manifest with no daemon in reach at all (browser mode, local daemon down); and a roster entry
 * from a daemon whose manifests predate `scope`, which `pluginScope.ts` completes from the copy
 * here rather than from a hand-written table keyed on id.
 */
const MANIFESTS: ReadonlyMap<string, PluginManifestMsg> = new Map(
  [assetStudioManifest, desktopPetManifest, uiStudioManifest, threeDPreviewerManifest, godotPlayManifest, zeroThemeManifest, gearZeroSyncManifest, gearZeroHelpManifest, gearZeroAssetsManifest]
    .map((manifest) => [manifest.id, manifest as PluginManifestMsg] as const),
);

/** This build's own copy of a bundled plugin's manifest, or `undefined` for a plugin it does not ship. */
export function bundledPluginManifest(pluginId: string): PluginManifestMsg | undefined {
  return MANIFESTS.get(pluginId);
}

/** Every manifest this build ships, in a fixed order -- what an `app`-level surface enumerates instead of a roster. */
export function bundledPluginManifests(): readonly PluginManifestMsg[] {
  return [...MANIFESTS.values()];
}

/**
 * The `sandbox` tokens a frame is created with. `allow-scripts` for every frame and never
 * `allow-same-origin`; `allow-downloads` only for a plugin whose manifest declares the `downloads`
 * permission -- Asset Studio's editor saves its exports from its own document. A widget that only
 * reads state and moves itself gets nothing beyond scripts (the least a frame can run with is the
 * default, not the most), and neither does UI Studio, whose exports are written into the project by
 * the service. This is the one place `permissions` changes what a frame can do.
 */
export function pluginFrameSandbox(permissions: readonly PluginPermission[]): string {
  return permissions.includes("downloads") ? "allow-scripts allow-downloads" : "allow-scripts";
}

/**
 * The document to load for one (plugin, contribution) pair, or `undefined` for a contribution this
 * build does not bundle.
 *
 * `undefined` is the ordinary answer for a manifest this build does not bundle. The roster still
 * lists the plugin and Machine Settings still shows it; what it does not get is a frame.
 */
export function pluginBundleUrl(pluginId: string, contributionId: string): string | undefined {
  return BUNDLES.get(`${pluginId} ${contributionId}`);
}
