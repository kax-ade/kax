/**
 * What a (plugin, contribution) frame is built from: the sandbox tokens from the manifest's
 * permissions, and the package-relative document the manifest names. Replaces `pluginBundles.ts`'s
 * literal URL table: a frame's document now comes from the machine's package (`pluginAssets.ts`)
 * through the loader (`plugins/frameLoader.ts`), so nothing here is a URL and the manifest's `entry`
 * is read -- as a file name inside the package the daemon itself validated, never as anything the
 * host fetches.
 *
 * # Why `entry` may be read now, and how
 *
 * `PluginContributionEditor.entry` (`packages/protocol/src/plugins.ts`) used to be refused outright:
 * a manifest value handed to `iframe.src` would let a malformed local manifest choose a URL loaded
 * into this page, and even a sanitised same-origin path would be a manifest picking which of this
 * build's files runs. That reasoning still holds, and the answer is not a stricter join. `entry` is
 * `frame/<name>.html` by schema (`PluginEntry`), the daemon refuses a package whose entry is not a
 * file inside it (`crates/cadred/src/plugins/packages.rs`), and the host never fetches it: it asks
 * the daemon for that file's bytes (`machine.plugins.asset.read`) and posts them to the loader as a
 * *document*, which runs them as `blob:` imports in an opaque-origin frame. Nothing about the frame's
 * URL, origin or fetchable scope is decided by the manifest.
 */

import type { MachinePluginStateMsg, PluginManifestMsg, PluginPermission } from "@cadre/protocol";
import assetStudioManifest from "../../../../plugins/asset-studio/manifest.json" with { type: "json" };
import desktopPetManifest from "../../../../plugins/desktop-pet/manifest.json" with { type: "json" };
import uiStudioManifest from "../../../../plugins/ui-studio/manifest.json" with { type: "json" };
import threeDPreviewerManifest from "../../../../plugins/3d-previewer/manifest.json" with { type: "json" };
import godotPlayManifest from "../../../../plugins/godot-play/manifest.json" with { type: "json" };
import zeroThemeManifest from "../../../../plugins/zero-theme/manifest.json" with { type: "json" };
import gearZeroSyncManifest from "../../../../plugins/gear-zero-sync/manifest.json" with { type: "json" };
import gearZeroHelpManifest from "../../../../plugins/gear-zero-help/manifest.json" with { type: "json" };
import gearZeroAssetsManifest from "../../../../plugins/gear-zero-assets/manifest.json" with { type: "json" };
import gitPanelManifest from "../../../../plugins/git-panel/manifest.json" with { type: "json" };

/**
 * The frame-bearing contribution kinds. Every arm that names an `entry` is here -- an editor, a
 * widget, a panel section and a panel view all become a sandboxed frame, and the host decision
 * that differs between them (a tab, a floating box, a section) is made where the frame is placed,
 * not here. A theme and a service have no frame and are absent on purpose.
 */
export type PluginFrameContributionKind = "editor" | "widget" | "panelSection" | "panelView";

/** The document a frame is built from, as one frame-bearing contribution declares it. */
export interface PluginFrameEntry {
  kind: PluginFrameContributionKind;
  /** `frame/<name>.html`, relative to the package: the path `readPluginAsset` asks the machine for. */
  entry: string;
  /** The plugin's declared permissions -- what {@link pluginFrameSandbox} decides the sandbox from. */
  permissions: readonly PluginPermission[];
}

/**
 * The manifests this build ships packages for -- the same `plugins/<dir>/manifest.json` files the
 * daemon reads from its bundled package root (`crates/cadred/src/plugins/packages.rs::load_roster`),
 * so the two cannot describe a plugin differently. Read where the roster cannot answer: a roster
 * entry from a daemon whose manifests predate `scope`, which `pluginScope.ts` completes from the
 * copy here rather than from a hand-written table keyed on id; and the pane's frame-kind question
 * for a tab restored before its machine's roster has been read.
 */
const MANIFESTS: ReadonlyMap<string, PluginManifestMsg> = new Map(
  [assetStudioManifest, desktopPetManifest, uiStudioManifest, threeDPreviewerManifest, godotPlayManifest, zeroThemeManifest, gearZeroSyncManifest, gearZeroHelpManifest, gearZeroAssetsManifest, gitPanelManifest]
    .map((manifest) => [manifest.id, manifest as PluginManifestMsg] as const),
);

/** This build's own copy of a bundled plugin's manifest, or `undefined` for a plugin it does not ship. */
export function bundledPluginManifest(pluginId: string): PluginManifestMsg | undefined {
  return MANIFESTS.get(pluginId);
}

/**
 * Every manifest this build ships, in a fixed order -- what an `app`-level surface enumerates
 * instead of a roster. Widgets are drawn from here and themes from the installed set, so both work
 * with no daemon in reach (spec §3, D5).
 */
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
 * The document one editor or widget contribution is built from, or `undefined`: for a roster entry
 * that has not been read, a plugin that does not declare the contribution, or a contribution of a
 * kind that has no frame (a service, a theme). `undefined` is the ordinary answer for the last: the
 * roster still lists the plugin and Machine Settings still shows it; what it does not get is a frame.
 */
export function pluginFrameEntry(plugin: MachinePluginStateMsg | undefined, contributionId: string): PluginFrameEntry | undefined {
  if (plugin === undefined) return undefined;
  for (const contribution of plugin.manifest.contributions) {
    if (isPluginFrameContribution(contribution) && contribution.id === contributionId) {
      return { kind: contribution.kind, entry: contribution.entry, permissions: plugin.manifest.permissions };
    }
  }
  return undefined;
}

/** Whether this contribution is one the host builds a sandboxed frame from -- see {@link PluginFrameContributionKind}. */
export function isPluginFrameContribution(
  contribution: PluginManifestMsg["contributions"][number],
): contribution is Extract<PluginManifestMsg["contributions"][number], { entry: string }> & { kind: PluginFrameContributionKind } {
  return contribution.kind === "editor" || contribution.kind === "widget"
    || contribution.kind === "panelSection" || contribution.kind === "panelView";
}
