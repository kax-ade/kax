/**
 * A deterministic Godot Design back end for the scenario page.
 *
 * The plugin's frame is the *product* document: it loads the upstream design client, which asks
 * the host for `status` and `project.discover` on mount, then for the project's layouts, scenes,
 * suggestions and asset catalog. Every one of those goes out over the bridge and lands on
 * `plugins/hostRuntime.ts`'s seam -- so, as `assetStudioFixture.ts` does for the studio, this file
 * installs the **real** method table (`registerGodotUiDesignBridge`) over an in-page answer to the
 * daemon's part, and nothing else is replaced.
 *
 * Answers are the daemon's envelope around the upstream `RpcResult`, which is what the real router
 * sends: `{ ok: true, value: { ok: true, value: ... } }`. The read path a first render takes is
 * implemented; every write, render and thumbnail answers with a protocol-valid `NOT_IMPLEMENTED`
 * refusal the view already knows how to show.
 *
 * Two fixtures share one seam. The runtime installed here answers only calls addressed to this
 * plugin and hands every other one to whatever runtime was installed before it, so the Asset Studio
 * fixture keeps working when both plugins are enabled in one scenario.
 */

import type {
  AssetCatalogV1,
  DesignPageSuggestionV1,
  ProjectSummary,
  SceneSummary,
} from "@cadre/godot-ui-design-plugin/browser";
import { GODOT_UI_DESIGN_PLUGIN_ID } from "@cadre/godot-ui-design-plugin/contract";
import { registerGodotUiDesignBridge } from "../plugins/godotUiDesignBridge.js";
import { pluginHostRuntime, setPluginHostRuntime, type PluginHostRuntime } from "../plugins/hostRuntime.js";
import type { PluginIdentity } from "../plugins/pluginClient.js";

/** The project the scenario opens on. Exported so a spec asserts the name rather than retyping it. */
export const GODOT_UI_DESIGN_FIXTURE_PROJECT_NAME = "Hollow Depths";
export const GODOT_UI_DESIGN_FIXTURE_PROJECT_ID = "3f4c1a2e-7d8b-4c9e-a1b2-c3d4e5f60718";

/** A fixed instant, so the catalog's `scannedAt` and every timestamp render the same twice. */
const FIXTURE_SCANNED_AT = "2026-01-15T09:00:00.000Z";

const PROJECT: ProjectSummary = {
  id: GODOT_UI_DESIGN_FIXTURE_PROJECT_ID,
  name: GODOT_UI_DESIGN_FIXTURE_PROJECT_NAME,
  relativePath: "game",
  godotVersion: "4.3",
  viewport: { width: 1152, height: 648 },
};

const SCENES: SceneSummary[] = [
  { path: "res://ui/hud.tscn", name: "hud", isMain: false },
  { path: "res://main.tscn", name: "main", isMain: true, runtimeBuilt: true, suggestedScenes: ["res://ui/hud.tscn"] },
  { path: "res://ui/chest_popup.tscn", name: "chest_popup", isMain: false },
];

const SUGGESTIONS: DesignPageSuggestionV1[] = [
  {
    id: "gameplay-hud",
    kind: "gameplay-hud",
    title: "Gameplay HUD",
    description: "Run timer, currency, HP/shield/level and five skill slots over the arena background.",
    confidence: "high",
    reason: "The project has a HUD scene, a skill-icon family and a currency icon.",
    referenceChain: ["res://main.tscn", "res://ui/hud.tscn"],
    targetScene: "res://ui/hud.tscn",
    heroAssetIds: [],
  },
  {
    id: "chest-popup",
    kind: "chest-popup",
    title: "Chest Reward Popup",
    description: "A modal reward panel with a chest, three item cards and a claim button family.",
    confidence: "medium",
    reason: "A chest sprite and a complete button state family were found.",
    referenceChain: ["res://ui/chest_popup.tscn"],
    targetScene: "res://ui/chest_popup.tscn",
    heroAssetIds: [],
  },
];

function catalog(query: string, category: string): AssetCatalogV1 {
  return {
    projectId: PROJECT.id,
    assets: [],
    collections: [],
    total: 0,
    offset: 0,
    limit: 60,
    query,
    category: category as AssetCatalogV1["category"],
    scannedAt: FIXTURE_SCANNED_AT,
  };
}

let installed: { dispose(): void } | undefined;

/** Install the fixture once; returns a disposer. A second call while installed is a no-op. */
export function installGodotUiDesignFixture(): () => void {
  if (installed !== undefined) return () => installed?.dispose();

  const calls: string[] = [];
  // The daemon's envelope around the upstream `RpcResult`.
  const ok = (value: unknown) => ({ ok: true, value: { ok: true, value } });
  const refuse = (pluginCode: string, message: string) => ({
    ok: true,
    value: { ok: false, error: { code: "bad-request", message, details: { issues: [], pluginCode } } },
  });

  const answer = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    calls.push(method);
    switch (method) {
      case "status":
        return ok({ pluginVersion: "0.5.0", available: true, godot: { path: "/Applications/Godot.app", version: "4.3.stable" } });
      case "project.discover":
        return ok({ projects: [PROJECT] });
      case "scene.list":
        return ok({ scenes: SCENES });
      case "layout.list":
        return ok({ layouts: [] });
      case "design.suggest":
        return ok({ suggestions: SUGGESTIONS });
      case "asset.list":
        return ok(catalog(typeof params.query === "string" ? params.query : "", typeof params.category === "string" ? params.category : "all"));
      default:
        return refuse("NOT_IMPLEMENTED", `This scenario fixture does not answer ${method}.`);
    }
  };

  const previous = pluginHostRuntime();
  const runtime: PluginHostRuntime = {
    canWrite(machineId: string, sessionId: string): boolean {
      return previous?.canWrite(machineId, sessionId) ?? true;
    },
    async call(identity: PluginIdentity, method: string, params?: unknown): Promise<unknown> {
      if (identity.pluginId === GODOT_UI_DESIGN_PLUGIN_ID) return answer(method, (params ?? {}) as Record<string, unknown>);
      if (previous) return previous.call(identity, method, params);
      throw new Error("no runtime answers this plugin in the scenario");
    },
    async upload(identity, request, bytes) {
      if (previous) return previous.upload(identity, request, bytes);
      throw new Error("this fixture does not accept uploads");
    },
    async download(identity, token) {
      if (previous) return previous.download(identity, token);
      throw new Error("this fixture has nothing to download");
    },
    sendInput(identity: PluginIdentity, text: string): boolean {
      if (identity.pluginId === GODOT_UI_DESIGN_PLUGIN_ID) {
        calls.push(`sendInput:${text}`);
        return true;
      }
      return previous?.sendInput(identity, text) ?? false;
    },
  };

  const uninstall = setPluginHostRuntime(runtime);
  const unregister = registerGodotUiDesignBridge();

  window.__cadreGodotUiDesignFixture = Object.freeze({
    get calls(): readonly string[] {
      return [...calls];
    },
  });

  let disposed = false;
  installed = {
    dispose(): void {
      if (disposed) return;
      disposed = true;
      uninstall();
      unregister();
      if (previous) setPluginHostRuntime(previous);
      if (window.__cadreGodotUiDesignFixture !== undefined) delete window.__cadreGodotUiDesignFixture;
      installed = undefined;
    },
  };
  return () => installed?.dispose();
}

/** Test hook: tear down whatever is installed, so one case cannot leak into the next. */
export function resetGodotUiDesignFixture(): void {
  installed?.dispose();
}

declare global {
  interface Window {
    __cadreGodotUiDesignFixture?: { readonly calls: readonly string[] };
  }
}
