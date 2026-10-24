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
import githubManifest from "../../../../plugins/github/manifest.json" with { type: "json" };
import gitlabManifest from "../../../../plugins/gitlab/manifest.json" with { type: "json" };
import coreManifest from "../../../../plugins/core/manifest.json" with { type: "json" };
import perforceManifest from "../../../../plugins/perforce/manifest.json" with { type: "json" };
import unrealProjectManifest from "../../../../plugins/unreal-project/manifest.json" with { type: "json" };
import unrealBuildManifest from "../../../../plugins/unreal-build/manifest.json" with { type: "json" };
import unrealTestManifest from "../../../../plugins/unreal-test/manifest.json" with { type: "json" };
import unrealCrashTriageManifest from "../../../../plugins/unreal-crash-triage/manifest.json" with { type: "json" };
import unrealContentAuditManifest from "../../../../plugins/unreal-content-audit/manifest.json" with { type: "json" };
import unrealDatatableManifest from "../../../../plugins/unreal-datatable/manifest.json" with { type: "json" };
import unrealInsightsManifest from "../../../../plugins/unreal-insights/manifest.json" with { type: "json" };
import unrealAssetsManifest from "../../../../plugins/unreal-assets/manifest.json" with { type: "json" };
import unrealLiveManifest from "../../../../plugins/unreal-live/manifest.json" with { type: "json" };
import unrealFarmManifest from "../../../../plugins/unreal-farm/manifest.json" with { type: "json" };

/**
 * The frame-bearing contribution kinds. Every arm that names an `entry` is here -- an editor, a
 * widget, a panel section and a panel view all become a sandboxed frame, and the host decision
 * that differs between them (a tab, a floating box, a section) is made where the frame is placed,
 * not here. A theme and a service have no frame and are absent on purpose.
 *
 * **Lifetime follows placement, with one exception.** A tab's frame lives while the tab is its
 * editor group's active one and is torn down -- port closed, iframe removed, bridge session
 * dropped -- when another tab takes that place or the tab closes; a section's goes when it is
 * collapsed, a widget's when it unmounts. The exception is an `editor` declaring `frame: "native"`,
 * which is retained (hidden, still live) across tab switches and torn down only when its tab
 * closes, because its host-managed native view must stay connected (`frameKindOf` in
 * `pluginPane.tsx`). A `panelView` cannot take that path: it has no `frame` field (`#1121`), and
 * the pane reads `native` off an editor only.
 */
export const PLUGIN_FRAME_CONTRIBUTION_KINDS = ["editor", "widget", "panelSection", "panelView"] as const;

/** One of {@link PLUGIN_FRAME_CONTRIBUTION_KINDS}. */
export type PluginFrameContributionKind = (typeof PLUGIN_FRAME_CONTRIBUTION_KINDS)[number];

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
  [assetStudioManifest, desktopPetManifest, uiStudioManifest, threeDPreviewerManifest, godotPlayManifest, zeroThemeManifest, gearZeroSyncManifest, gearZeroHelpManifest, gearZeroAssetsManifest, gitPanelManifest, githubManifest, gitlabManifest, coreManifest, perforceManifest, unrealProjectManifest, unrealBuildManifest, unrealTestManifest,
    unrealCrashTriageManifest, unrealContentAuditManifest, unrealDatatableManifest, unrealInsightsManifest, unrealAssetsManifest, unrealLiveManifest, unrealFarmManifest]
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
 * the service. This is the one place `permissions` changes what a frame *is*; the other, where a
 * declared permission decides what a frame may *ask for*, is {@link declaresDataPermission}.
 */
export function pluginFrameSandbox(permissions: readonly PluginPermission[]): string {
  return permissions.includes("downloads") ? "allow-scripts allow-downloads" : "allow-scripts";
}

/**
 * The declared permissions that open the `plugin.data.*` family (#1113).
 *
 * **The family, not a gate on each member.** What this decides is whether a plugin may use the data
 * family *at all*; which member it calls is not looked at, so a manifest declaring only `data:git`
 * still reaches `plugin.data.sessions.*`. That is the deliberate limit of this rule and it is
 * stated rather than implied: enforcing the members individually is the deferral the owner took,
 * and this is the one part of it that could not be left standing.
 *
 * **Why the *empty* case is the one that had to be fixed.** The declared list is a disclosure, and
 * disclosure is all it is: §5.3 of the panel/data design and `docs/known-limitations.md` both say
 * plainly that a declared permission is not checked. That posture holds for a plugin declaring
 * `data:git` and reading sessions too — the person was told the plugin may read the family, and it
 * read the family. It does **not** hold for a plugin declaring nothing: the install screen shows it
 * no data chip at all, so the list reads as "this one cannot read your sessions" while it reads
 * them anyway. A disclosure that is not merely incomplete but *wrong* is worse than no screen, and
 * that is what this rule removes.
 *
 * **`panel` is not one of these, on purpose.** It is about *rendering* a surface inside a host
 * panel and carries no data reach of its own — `PluginPermission`'s own comment says so — so a
 * manifest declaring `panel` and nothing else is refused the family exactly like one declaring
 * nothing at all. A section that draws itself from data it supplies has nothing to read.
 *
 * `data:files` counts, and that follows from the rule being about an *absence*. It is a reserved
 * value no method consumes yet (see `PluginPermission`), but a manifest that declares it is a
 * manifest that declared a data permission, which is the whole of the question here.
 */
export const PLUGIN_DATA_PERMISSIONS = ["data:sessions", "data:git", "data:files"] as const satisfies readonly PluginPermission[];

/** The prefix every data permission shares, so a value this build does not know still counts. */
export const PLUGIN_DATA_PERMISSION_PREFIX = "data:";

/**
 * Whether a manifest's declared permissions open the `plugin.data.*` family.
 *
 * Read from the **prefix** rather than from {@link PLUGIN_DATA_PERMISSIONS} so a `data:*` value a
 * future build adds counts here without a second edit — a list to keep in step is a list that
 * eventually is not. `undefined` (a manifest no one read) is **not** a declaration: it is refused,
 * which is the same answer as an empty list and the conservative direction for an unknown.
 */
export function declaresDataPermission(permissions: readonly PluginPermission[] | undefined): boolean {
  return permissions?.some((permission) => permission.startsWith(PLUGIN_DATA_PERMISSION_PREFIX)) === true;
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
  return (PLUGIN_FRAME_CONTRIBUTION_KINDS as readonly string[]).includes(contribution.kind);
}
