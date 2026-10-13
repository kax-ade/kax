/**
 * The bundled plugins as a daemon would report them, for the scenarios that have no daemon.
 *
 * The manifests are the real `plugins/<dir>/manifest.json` files -- the same ones the daemon loads
 * from its bundled package root (`crates/cadred/src/plugins/packages.rs::load_roster`) and the same
 * ones `workbench/pluginFrames.ts` imports -- so a scenario cannot describe a plugin differently from
 * the package it opens. `pluginRoster.test.ts` parses every entry with the wire schema, which is the
 * drift guard the hand-written copies this replaced never had.
 *
 * Every entry is `installed` as a bundled package: `source: "bundled"`, the manifest's own version,
 * one fixed timestamp and `platform: "any"`, which is what the loader reports for a package that
 * ships with the app. `enabled` is `false` throughout -- the default on a fresh machine -- and the
 * scenarios that want a plugin on flip it per id.
 *
 * Its own module rather than a block in `registry.tsx` so the test can import it without evaluating
 * ten thousand lines of scenario fixtures.
 */

import type { MachinePluginStateMsg, PluginInstalledMsg, PluginManifestMsg } from "@cadre/protocol";
import assetStudioManifest from "../../../../plugins/asset-studio/manifest.json" with { type: "json" };
import gitPanelManifest from "../../../../plugins/git-panel/manifest.json" with { type: "json" };
import githubManifest from "../../../../plugins/github/manifest.json" with { type: "json" };
import gitlabManifest from "../../../../plugins/gitlab/manifest.json" with { type: "json" };
import desktopPetManifest from "../../../../plugins/desktop-pet/manifest.json" with { type: "json" };
import gearZeroAssetsManifest from "../../../../plugins/gear-zero-assets/manifest.json" with { type: "json" };
import gearZeroHelpManifest from "../../../../plugins/gear-zero-help/manifest.json" with { type: "json" };
import gearZeroSyncManifest from "../../../../plugins/gear-zero-sync/manifest.json" with { type: "json" };
import godotPlayManifest from "../../../../plugins/godot-play/manifest.json" with { type: "json" };
import threeDPreviewerManifest from "../../../../plugins/3d-previewer/manifest.json" with { type: "json" };
import uiStudioManifest from "../../../../plugins/ui-studio/manifest.json" with { type: "json" };
import zeroThemeManifest from "../../../../plugins/zero-theme/manifest.json" with { type: "json" };
import coreManifest from "../../../../plugins/core/manifest.json" with { type: "json" };

/** One bundled package's provenance, as the daemon's loader stamps it. */
function bundled(version: string): PluginInstalledMsg {
  return { version, source: "bundled", installedAt: "2026-09-01T00:00:00Z", platform: "any" };
}

function entry(manifest: unknown): MachinePluginStateMsg {
  const typed = manifest as PluginManifestMsg;
  return { manifest: typed, enabled: false, installed: bundled(typed.version) };
}

/**
 * Alphabetical by id, as the daemon now orders its roster; nothing may assume a position in this
 * list -- the scenarios find a plugin by `manifest.id`.
 */
export const BUNDLED_PLUGIN_ROSTER: readonly MachinePluginStateMsg[] = [
  threeDPreviewerManifest,
  assetStudioManifest,
  coreManifest,
  desktopPetManifest,
  gearZeroAssetsManifest,
  gearZeroHelpManifest,
  gearZeroSyncManifest,
  gitPanelManifest,
  githubManifest,
  gitlabManifest,
  godotPlayManifest,
  uiStudioManifest,
  zeroThemeManifest,
].map(entry);
