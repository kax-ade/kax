import gameDesignManifest from "../../../../../plugins/game-design/manifest.json" with { type: "json" };
/** `#bundled-plugins/manifests`: the manifests this build ships packages for. See `api.ts`. */
import type { PluginManifestMsg } from "@cadre/protocol";
import gameLibraryManifest from "../../../../../plugins/game-library/manifest.json" with { type: "json" };
import coordinatorManifest from "../../../../../plugins/project-coordinator/manifest.json" with { type: "json" };
import gameBuildManifest from "../../../../../plugins/game-build/manifest.json" with { type: "json" };
import gameExportManifest from "../../../../../plugins/game-export/manifest.json" with { type: "json" };
import gameIdeasManifest from "../../../../../plugins/game-ideas/manifest.json" with { type: "json" };
import assetStudioManifest from "../../../../../plugins/asset-studio/manifest.json" with { type: "json" };
import remoteFileManagerManifest from "../../../../../plugins/remote-file-manager/manifest.json" with { type: "json" };
import desktopPetManifest from "../../../../../plugins/desktop-pet/manifest.json" with { type: "json" };
import uiStudioManifest from "../../../../../plugins/ui-studio/manifest.json" with { type: "json" };
import threeDPreviewerManifest from "../../../../../plugins/3d-previewer/manifest.json" with { type: "json" };
import phoneCheckManifest from "../../../../../plugins/phone-check/manifest.json" with { type: "json" };
import gamePreviewManifest from "../../../../../plugins/game-preview/manifest.json" with { type: "json" };
import godotPlayManifest from "../../../../../plugins/godot-play/manifest.json" with { type: "json" };
import zeroThemeManifest from "../../../../../plugins/zero-theme/manifest.json" with { type: "json" };
import gearZeroSyncManifest from "../../../../../plugins/gear-zero-sync/manifest.json" with { type: "json" };
import gearZeroHelpManifest from "../../../../../plugins/gear-zero-help/manifest.json" with { type: "json" };
import gearZeroAssetsManifest from "../../../../../plugins/gear-zero-assets/manifest.json" with { type: "json" };
import tripoManifest from "../../../../../plugins/tripo/manifest.json" with { type: "json" };
import gitPanelManifest from "../../../../../plugins/git-panel/manifest.json" with { type: "json" };
import githubManifest from "../../../../../plugins/github/manifest.json" with { type: "json" };
import gitlabManifest from "../../../../../plugins/gitlab/manifest.json" with { type: "json" };
import coreManifest from "../../../../../plugins/core/manifest.json" with { type: "json" };
import perforceManifest from "../../../../../plugins/perforce/manifest.json" with { type: "json" };
import unrealProjectManifest from "../../../../../plugins/unreal-project/manifest.json" with { type: "json" };
import unrealBuildManifest from "../../../../../plugins/unreal-build/manifest.json" with { type: "json" };
import unrealTestManifest from "../../../../../plugins/unreal-test/manifest.json" with { type: "json" };
import unrealCrashTriageManifest from "../../../../../plugins/unreal-crash-triage/manifest.json" with { type: "json" };
import unrealContentAuditManifest from "../../../../../plugins/unreal-content-audit/manifest.json" with { type: "json" };
import unrealDatatableManifest from "../../../../../plugins/unreal-datatable/manifest.json" with { type: "json" };
import unrealInsightsManifest from "../../../../../plugins/unreal-insights/manifest.json" with { type: "json" };
import unrealAssetsManifest from "../../../../../plugins/unreal-assets/manifest.json" with { type: "json" };
import unrealLiveManifest from "../../../../../plugins/unreal-live/manifest.json" with { type: "json" };
import unrealFarmManifest from "../../../../../plugins/unreal-farm/manifest.json" with { type: "json" };
import claudeManifest from "../../../../../plugins/claude/manifest.json" with { type: "json" };
import codexManifest from "../../../../../plugins/codex/manifest.json" with { type: "json" };
import geminiManifest from "../../../../../plugins/gemini/manifest.json" with { type: "json" };
import computerUseManifest from "../../../../../plugins/computer-use/manifest.json" with { type: "json" };
import promptEnhanceManifest from "../../../../../plugins/prompt-enhance/manifest.json" with { type: "json" };
import type { BundledManifests } from "./api.js";

export const BUNDLED_MANIFESTS: BundledManifests = [
  gameDesignManifest,
  gameLibraryManifest,
  coordinatorManifest,
  remoteFileManagerManifest,
  gameBuildManifest,
  gameExportManifest,
  gameIdeasManifest,
  tripoManifest,
  assetStudioManifest, desktopPetManifest, uiStudioManifest, threeDPreviewerManifest, godotPlayManifest, gamePreviewManifest, phoneCheckManifest, zeroThemeManifest, gearZeroSyncManifest, gearZeroHelpManifest, gearZeroAssetsManifest, gitPanelManifest, githubManifest, gitlabManifest, coreManifest, perforceManifest, unrealProjectManifest, unrealBuildManifest, unrealTestManifest, unrealCrashTriageManifest, unrealContentAuditManifest, unrealDatatableManifest, unrealInsightsManifest, unrealAssetsManifest, unrealLiveManifest, unrealFarmManifest, claudeManifest, codexManifest, geminiManifest, computerUseManifest, promptEnhanceManifest,
].map((manifest) => manifest as PluginManifestMsg);
