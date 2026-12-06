import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PluginContribution, PluginEntry, PluginManifest, type MachinePluginStateMsg } from "@cadre/protocol";
import { z } from "zod";
import { PLUGIN_FRAME_CONTRIBUTION_KINDS, bundledPluginManifest, bundledPluginManifests, declaresDataPermission, pluginFrameEntry, pluginFrameSandbox } from "./pluginFrames.js";
import { BUNDLED_PLUGINS_PRESENT } from "../test-support/bundledPlugins.js";

const PLUGINS_DIR = resolve(fileURLToPath(import.meta.url), "../../../../../plugins");

const PALETTE = { bg: "#000000", surface: "#000000", fg: "#ffffff", muted: "#888888", border: "#444444", accent: "#00ff00", accentFg: "#000000", ok: "#00ff00", warn: "#ffff00", err: "#ff0000" };

const plugin: MachinePluginStateMsg = {
  enabled: true,
  manifest: {
    id: "studio",
    name: "Studio",
    version: "1.2.3",
    engines: { cadre: "*" },
    permissions: ["network"],
    contributions: [
      { kind: "editor", id: "studio.editor", title: "Studio", entry: "frame/studio.editor.html", scope: { min: "project", max: "session" } },
      { kind: "widget", id: "studio.widget", title: "Pet", entry: "frame/studio.widget.html", scope: { min: "app", max: "app" } },
      { kind: "service", id: "studio.service", name: "Studio service", runtime: "daemon", scope: { min: "project", max: "session" } },
      { kind: "theme", id: "studio.theme", name: "Dark", radius: "4px", density: "compact", light: PALETTE, dark: PALETTE },
      { kind: "panelSection", id: "studio.section", panel: "summary", title: "Commits", entry: "frame/studio.section.html", scope: { min: "session", max: "session" } },
      { kind: "panelView", id: "studio.view", title: "Commit", entry: "frame/studio.view.html", scope: { min: "project", max: "session" } },
    ],
  },
};

describe("pluginFrameSandbox", () => {
  it("is allow-scripts alone unless the manifest declares downloads, and never allow-same-origin", () => {
    expect(pluginFrameSandbox([])).toBe("allow-scripts");
    expect(pluginFrameSandbox(["network", "storage"])).toBe("allow-scripts");
    expect(pluginFrameSandbox(["network", "storage", "downloads"])).toBe("allow-scripts allow-downloads");
    expect(pluginFrameSandbox(["downloads"])).not.toContain("allow-same-origin");
  });
});

describe("pluginFrameEntry", () => {
  it("finds an editor's document and carries the plugin's permissions beside it", () => {
    expect(pluginFrameEntry(plugin, "studio.editor")).toEqual({ kind: "editor", entry: "frame/studio.editor.html", permissions: ["network"] });
  });

  it("finds a widget's document", () => {
    expect(pluginFrameEntry(plugin, "studio.widget")).toEqual({ kind: "widget", entry: "frame/studio.widget.html", permissions: ["network"] });
  });

  it("finds a panel section's document, which is what puts one in the Summary card", () => {
    // The client half of `readable_paths`: without this the daemon would serve the bytes and the
    // card would have nothing to mount them in.
    expect(pluginFrameEntry(plugin, "studio.section")).toEqual({ kind: "panelSection", entry: "frame/studio.section.html", permissions: ["network"] });
  });

  it("finds a panel view's document, which is what opens it as a right-panel tab", () => {
    expect(pluginFrameEntry(plugin, "studio.view")).toEqual({ kind: "panelView", entry: "frame/studio.view.html", permissions: ["network"] });
  });

  it("has no document for a service or a theme, nor for a contribution the manifest does not declare", () => {
    expect(pluginFrameEntry(plugin, "studio.service")).toBeUndefined();
    expect(pluginFrameEntry(plugin, "studio.theme")).toBeUndefined();
    expect(pluginFrameEntry(plugin, "studio.other")).toBeUndefined();
  });

  it("is undefined for a roster that has not been read", () => {
    expect(pluginFrameEntry(undefined, "studio.editor")).toBeUndefined();
  });
});

describe("declaresDataPermission", () => {
  it("is true on any data permission and false on the ones that carry no data reach", () => {
    // `panel` is the case this rule exists to keep apart from the rest: it is about rendering a
    // surface inside a host panel, and `PluginPermission`'s own comment says it "carries no data
    // reach of its own". A section that declares only `panel` and draws itself from data it
    // supplies has nothing to read, so it is refused the family exactly like a manifest that
    // declares nothing at all.
    expect(declaresDataPermission(["data:sessions"])).toBe(true);
    expect(declaresDataPermission(["data:git"])).toBe(true);
    expect(declaresDataPermission(["data:files"])).toBe(true);
    expect(declaresDataPermission(["network", "storage", "downloads", "data:git"])).toBe(true);
    expect(declaresDataPermission(["panel"])).toBe(false);
    expect(declaresDataPermission(["panel", "network", "storage", "downloads"])).toBe(false);
    expect(declaresDataPermission([])).toBe(false);
  });

  it("treats an unread manifest as no declaration, which is the conservative direction", () => {
    // Not "unknown, so allow": a manifest nobody has read is not a declaration, and a plugin whose
    // declaration cannot be read is not one this host will read data for.
    expect(declaresDataPermission(undefined)).toBe(false);
  });

  it("reads the prefix rather than a list, so a value a later build adds counts without an edit here", () => {
    // Written against the prefix on purpose: a list of the three today's build knows would have to
    // be extended in lockstep with `PluginPermission`, and a list that must be kept in step is one
    // that eventually is not.
    expect(declaresDataPermission(["data:something-later" as never])).toBe(true);
  });
});

describe("the bundled packages and the data family (#1113)", () => {
  it.skipIf(!BUNDLED_PLUGINS_PRESENT)("leaves the reference consumer, cadre.git-panel, with the family it was built against", () => {
    /*
      The one plugin that reads through the family in production. Its frame calls
      `plugin.data.vcs.summary`, `.vcs.remote` and `.sessions.events`, and its manifest declares
      `panel`, `data:sessions` and `data:git` — so the gate this change adds must leave it exactly
      as it was. Asserted against the **real manifest on disk** rather than a copy here: the point
      is that the package this build ships passes the rule, and a copy would only be a copy.
    */
    const manifest = bundledPluginManifest("cadre.git-panel");
    expect(manifest, "the git panel is bundled by this build").toBeDefined();
    expect(declaresDataPermission(manifest!.permissions)).toBe(true);
  });

  it.skipIf(!BUNDLED_PLUGINS_PRESENT)("refuses the family to every bundled package that does not declare one, by name", () => {
    /*
      The other direction, over the whole roster rather than one plugin: a bundled package is not
      exempt from the rule, and any of these that later grows a `plugin.data.*` call would be
      refused until its manifest declares one. Two bundled packages declare a `data:*` today —
      `cadre.git-panel`, which reads `vcs.*` and the session's events, and `cadre.core`, which reads
      the session's subagents and its transcript — and everything else here reads nothing.

      **The lists are written out rather than derived from the predicate they assert.** Selecting the
      manifests with `!declaresDataPermission(...)` and then asserting that predicate is false would
      be a tautology that passes for any implementation, including one that refuses everybody or
      nobody — and it would quietly absorb a *new* bundled plugin into the refused set instead of
      failing when one appears. Named this way, a package added to `plugins/` fails this case until
      somebody decides which side it is on.
    */
    const refused = [
      "cadre.3d-previewer", "cadre.asset-studio", "cadre.desktop-pet", "cadre.game-build", "cadre.game-design", "cadre.game-export", "cadre.game-ideas", "cadre.game-library", "cadre.gear-zero-assets",
      "cadre.gear-zero-help", "cadre.gear-zero-sync", "cadre.godot-play", "cadre.remote-file-manager", "cadre.tripo", "cadre.ui-studio", "cadre.zero-theme",
      // Game Preview uses its scoped native service, never the data family.
      "cadre.game-preview", "cadre.phone-check",
      // The forge plugins read nothing through the data family: the daemon's forge routers read the
      // checkout and the session's record themselves, and the frame contributes rows the broker
      // gathered. So they declare no `data:*` and are refused it like any other package.
      "cadre.github", "cadre.gitlab",
      // Perforce reads its own service, never the data family: `plugin.data.vcs.*` is answered by
      // running `git`, so there is nothing in the family a depot panel could use.
      "cadre.perforce",
      // Project Coordinator reads its native service and declares no data-family access.
      "cadre.project-coordinator",
      // The Unreal plugins read the project through their own Node services, fenced to the
      // workspace the daemon hands over, because `data:files` is not served; their panel sections
      // call only those services. Nothing in them asks the data family for anything.
      "cadre.unreal-build", "cadre.unreal-project", "cadre.unreal-test",
      "cadre.unreal-assets", "cadre.unreal-content-audit", "cadre.unreal-crash-triage", "cadre.unreal-datatable",
      "cadre.unreal-insights", "cadre.unreal-live",
      // The farm has no frame and no Node service: a daemon router forwards its calls to another
      // machine's Unreal Build, and nothing it does reads through the data family.
      "cadre.unreal-farm",
      // Native agent-provider plugins ship out-of-process Rust provider binaries and no UI frames.
      "cadre.claude", "cadre.codex", "cadre.gemini",
      // Native kernel-extracted service plugins with no UI frames or data-family access.
      "cadre.computer-use", "cadre.prompt-enhance",
    ];
    const admitted = ["cadre.git-panel", "cadre.core"];
    for (const id of refused) {
      const manifest = bundledPluginManifest(id);
      expect(manifest, `${id} is bundled by this build`).toBeDefined();
      expect(declaresDataPermission(manifest!.permissions), id).toBe(false);
    }
    for (const id of admitted) {
      expect(declaresDataPermission(bundledPluginManifest(id)!.permissions), id).toBe(true);
    }
    // The two sides partition the roster exactly, so neither a new package nor a changed
    // declaration can hide in the gap between them.
    expect([...refused, ...admitted].sort()).toEqual(bundledPluginManifests().map((manifest) => manifest.id).sort());
  });
});

describe("bundledPluginManifest", () => {
  it.skipIf(!BUNDLED_PLUGINS_PRESENT)("answers for the seven packages this build ships and nothing else", () => {
    for (const id of ["cadre.asset-studio", "cadre.desktop-pet", "cadre.ui-studio", "cadre.3d-previewer", "cadre.godot-play", "cadre.zero-theme", "cadre.gear-zero-sync"]) {
      expect(bundledPluginManifest(id)?.id, id).toBe(id);
    }
    expect(bundledPluginManifest("aseprite")).toBeUndefined();
    expect(bundledPluginManifest("")).toBeUndefined();
  });

  it.skipIf(!BUNDLED_PLUGINS_PRESENT)("names a frame/ document for every frame-bearing contribution it ships", () => {
    /*
      Derived rather than listed (#1103): the packages are every manifest this build bundles, and the
      kinds are the client's own frame-kind list, so a new plugin or a new frame-bearing kind is
      covered without an edit here. The earlier version named six plugins and two kinds, and a
      `panelSection` or an eleventh plugin walked straight past it.
    */
    const kinds: readonly string[] = PLUGIN_FRAME_CONTRIBUTION_KINDS;
    // The fence on the derivation itself: the list must name exactly the arms whose `entry` is a frame
    // document (`PluginEntry`) in the protocol, so a kind dropped from it, or a new frame arm nobody
    // added, fails here rather than quietly shrinking what the loop below checks.
    const frameArms = PluginContribution.options.flatMap((arm) =>
      arm instanceof z.ZodObject && arm.shape.kind instanceof z.ZodLiteral && (arm.shape as Record<string, unknown>).entry === PluginEntry ? [String(arm.shape.kind.value)] : []);
    expect([...kinds].sort(), "the client's frame kinds are the protocol's frame-entry arms").toEqual(frameArms.sort());
    let checked = 0;
    for (const manifest of bundledPluginManifests()) {
      for (const contribution of manifest.contributions) {
        if (!kinds.includes(contribution.kind)) continue;
        expect(pluginFrameEntry({ manifest, enabled: true }, contribution.id)?.entry, `${manifest.id} ${contribution.id}`).toMatch(/^frame\/[A-Za-z0-9._-]+\.html$/);
        checked += 1;
      }
    }
    expect(checked, "the bundled roster ships at least one frame").toBeGreaterThan(0);
  });
});

/**
 * The three registries a plugin lives in -- the manifest files on disk (what the daemon's package
 * loader reads), this build's own copies of them, and `plugin-frames.json` (what actually builds a
 * frame document into each package) -- must agree, and nothing at build time enforced it: a mismatch
 * degraded silently to a tab with no frame. This is the fence. Ported from `pluginBundles.test.ts`
 * when frame documents stopped being a URL table in this build and became files in a package.
 */
describe("bundled plugin registries agree", () => {
  const FRAMES = JSON.parse(readFileSync(resolve(fileURLToPath(import.meta.url), "../../../plugin-frames.json"), "utf8")) as Record<string, { plugin?: string; loader?: boolean }>;
  const manifestDirs = readdirSync(PLUGINS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && readdirSync(resolve(PLUGINS_DIR, entry.name)).includes("manifest.json"))
    .map((entry) => entry.name);

  it.skipIf(!BUNDLED_PLUGINS_PRESENT)("every manifest on disk is bundled by the client, byte for byte, and parses", () => {
    expect(manifestDirs.length).toBeGreaterThan(0);
    for (const dir of manifestDirs) {
      const onDisk = JSON.parse(readFileSync(resolve(PLUGINS_DIR, dir, "manifest.json"), "utf8"));
      expect(PluginManifest.safeParse(onDisk).success, dir).toBe(true);
      expect(bundledPluginManifest(onDisk.id), `${dir}: bundled by the client`).toEqual(onDisk);
    }
    expect(bundledPluginManifests().map((manifest) => manifest.id).sort()).toEqual(
      manifestDirs.map((dir) => JSON.parse(readFileSync(resolve(PLUGINS_DIR, dir, "manifest.json"), "utf8")).id as string).sort(),
    );
  });

  it.skipIf(!BUNDLED_PLUGINS_PRESENT)("every frame-bearing contribution has a frame document built for it, and every built frame has a contribution", () => {
    const declared = new Set<string>();
    for (const manifest of bundledPluginManifests()) {
      for (const contribution of manifest.contributions) {
        // **Every kind that carries a frame**, not only editors and widgets. `panelSection` and
        // `panelView` (#1080) carry a frame document too, and `build-plugin-packages.mjs`'s
        // `frameOutputs` already builds them — so a check that skipped them reported the first
        // `panelSection` to ship as an *orphan*: "a frame nothing declares", for a frame that is
        // declared. The two lists must name the same kinds or they disagree about what is real.
        if (!(PLUGIN_FRAME_CONTRIBUTION_KINDS as readonly string[]).includes(contribution.kind)) continue;
        const entry = pluginFrameEntry({ manifest, enabled: true }, contribution.id);
        expect(entry, `${manifest.id} ${contribution.id}: a frame document`).toBeDefined();
        // `build-plugin-packages.mjs` builds `frame/<name>.html` from the `plugin-frames.json` key
        // named for the contribution; without that entry the package would ship no document.
        expect(FRAMES, `${contribution.id}: built by build-plugin-packages.mjs`).toHaveProperty(contribution.id);
        expect(FRAMES[contribution.id]!.plugin, `${contribution.id}: built into its own package`).toBe(manifest.id);
        declared.add(contribution.id);
      }
    }
    // The reverse: a frame nothing declares is a document this build ships for no one. The loader is
    // the one frame that is the app's rather than a package's, so it is excluded by name.
    expect(Object.entries(FRAMES).filter(([, spec]) => spec.loader !== true).map(([name]) => name).sort()).toEqual([...declared].sort());
  });

  it("every declared icon names a glyph and a tone the client draws", () => {
    for (const manifest of bundledPluginManifests()) {
      if (!manifest.icon) continue;
      expect(["canvas", "volume", "interface", "play", "companion", "theme", "sync", "help", "library"], `${manifest.id}: glyph`).toContain(manifest.icon.glyph);
      expect(["violet", "emerald", "sky", "rose", "amber", "slate"], `${manifest.id}: tone`).toContain(manifest.icon.tone);
    }
  });

  it("keeps the icon file the third-party path leans on beside every manifest that draws a glyph", () => {
    /*
      Two icon paths, and this holds the second one honest. A bundled manifest draws its `glyph`
      from art this build ships, so its `icon.svg` is never *needed* by the app -- but the file is
      what proves a stranger's package can have artwork at all: the daemon reports the file it found
      (`MachinePluginState.iconFile`) and `PluginIcon` renders those bytes for a manifest with no
      glyph. Deleting those files would leave that path with nothing exercising it here.
    */
    for (const dir of manifestDirs) {
      const manifest = JSON.parse(readFileSync(resolve(PLUGINS_DIR, dir, "manifest.json"), "utf8")) as { icon?: unknown };
      if (manifest.icon === undefined) continue;
      const hasFile = existsSync(resolve(PLUGINS_DIR, dir, "icon.svg")) || existsSync(resolve(PLUGINS_DIR, dir, "icon.png"));
      expect(hasFile, `${dir}: an icon file on disk`).toBe(true);
    }
  });

  it("computes the sandbox from permissions alone", () => {
    expect(pluginFrameSandbox(["network", "storage"])).toBe("allow-scripts");
    expect(pluginFrameSandbox(["downloads"])).toBe("allow-scripts allow-downloads");
  });
});
