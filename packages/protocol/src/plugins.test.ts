import { describe, it, expect } from "vitest";
import { z } from "zod";
import {
  MachinePluginState,
  MachinePluginUnreadable,
  MachinePluginsAssetReadCmd,
  MachinePluginsInstallCmd,
  MachinePluginsReadCmd,
  MachinePluginsResult,
  MachinePluginsSetEnabledCmd,
  type MachinePluginsUninstallCmdMsg,
  PLUGIN_ASSET_CHUNK,
  PluginCall,
  PluginContribution,
  PluginContributionEditor,
  PluginContributionPanelSection,
  PluginContributionPanelView,
  PluginContributionService,
  PluginContributionTheme,
  PluginError,
  PluginManifest,
  PluginPackageDirectory,
  PluginPermission,
  PluginResult,
  PluginUnreadableReason,
  PluginScope,
  validatePluginManifest,
  validateUninstall,
} from "./plugins.js";

const editorContribution = {
  kind: "editor",
  id: "cadre.asset-studio.editor",
  title: "Asset Studio",
  entry: "frame/asset-studio.editor.html",
  scope: { min: "project", max: "session" },
};

const sectionContribution = {
  kind: "panelSection",
  panel: "summary",
  id: "cadre.git.commits",
  title: "Commits",
  icon: { glyph: "sync", tone: "emerald" },
  sizeHint: "compact",
  scope: { min: "app", max: "session" },
  entry: "frame/git.commits.html",
};

const viewContribution = {
  kind: "panelView",
  id: "cadre.git.commit",
  title: "Commit",
  scope: { min: "app", max: "session" },
  entry: "frame/git.commit.html",
};

const serviceContribution = {
  kind: "service",
  id: "cadre.asset-studio.service",
  name: "Asset Studio Service",
  scope: { min: "project", max: "session" },
  runtime: "daemon",
};

const midnightPalette = {
  bg: "#090B10",
  surface: "#121722",
  fg: "#E8EDF7",
  muted: "#9AA3B8",
  border: "#2A3143",
  accent: "#8B9CFF",
  accentFg: "#090B10",
  ok: "#4FC07F",
  warn: "#E6B422",
  err: "#FF7B86",
};

const themeContribution = {
  kind: "theme",
  id: "midnight.dark",
  name: "Midnight",
  radius: "0.75rem",
  density: "comfortable",
  light: midnightPalette,
  dark: midnightPalette,
  fonts: { body: "Space Grotesk", mono: "Space Mono" },
  surface: { borderWidth: "2px", popShadow: "4px" },
};

const assetStudioManifest = {
  id: "cadre.asset-studio",
  name: "Asset Studio",
  version: "0.1.0",
  engines: { cadre: ">=0.2.0" },
  permissions: ["network", "storage"] satisfies PluginPermission[],
  contributions: [editorContribution, serviceContribution],
};

describe("PluginContribution", () => {
  it("parses each contribution kind", () => {
    expect(PluginContribution.parse(editorContribution)).toEqual(editorContribution);
    expect(PluginContribution.parse(serviceContribution)).toEqual(serviceContribution);
    expect(PluginContribution.parse(themeContribution)).toEqual(themeContribution);
    expect(PluginContribution.parse(sectionContribution)).toEqual(sectionContribution);
    expect(PluginContribution.parse(viewContribution)).toEqual(viewContribution);
  });

  it("requires a panel section to name a panel this build draws", () => {
    // Closed on purpose: a section names a panel the host already has, so a name it does not
    // recognise is a manifest this build cannot honour and refuses rather than half-renders.
    expect(PluginContribution.safeParse({ ...sectionContribution, panel: "timeline" }).success).toBe(false);
    expect(PluginContribution.safeParse({ ...sectionContribution, panel: undefined }).success).toBe(false);
  });

  it("requires a panel section's icon, when it has one, to be the same named pair as every other", () => {
    expect(PluginContribution.safeParse({ ...sectionContribution, icon: { glyph: "nope", tone: "emerald" } }).success).toBe(false);
    expect(PluginContribution.safeParse({ ...sectionContribution, icon: { glyph: "sync", tone: "nope" } }).success).toBe(false);
    // Never a URL: a manifest is data, and data must not pick which bytes the host loads.
    expect(PluginContribution.safeParse({ ...sectionContribution, icon: "icon.svg" }).success).toBe(false);
  });

  it("bounds a section's size hint to the two layouts that exist", () => {
    expect(PluginContribution.safeParse({ ...sectionContribution, sizeHint: "huge" }).success).toBe(false);
    const { sizeHint: _dropped, icon: _icon, ...minimal } = sectionContribution;
    expect(PluginContribution.parse(minimal)).toEqual(minimal);
  });

  it("holds both panel arms to the entry and scope grammar every other frame-bearing kind uses", () => {
    for (const contribution of [sectionContribution, viewContribution]) {
      // `frame/<name>.html`, never a URL and never a path out of the package.
      expect(PluginContribution.safeParse({ ...contribution, entry: "https://example.test/x.html" }).success).toBe(false);
      expect(PluginContribution.safeParse({ ...contribution, entry: "../escape.html" }).success).toBe(false);
      // A broken scope chain is refused, as it is everywhere.
      expect(PluginContribution.safeParse({ ...contribution, scope: { min: "session", max: "project" } }).success).toBe(false);
    }
  });

  /**
   * The union is still closed, and the roster no longer is.
   *
   * `PluginContribution` is a `z.discriminatedUnion` on `kind`, so an arm this build does not have
   * is a **hard parse failure**, not an inert object. That has not changed and is deliberate: the
   * member list is what this *build* knows, and a schema that shrugged at an unknown arm could not
   * tell it from a typo. What changed is where the failure is allowed to land.
   *
   * It used to land on the whole `machine.plugins.result` -- one unreadable arm took the entire
   * `MachinePluginState[]` with it, `decodeDaemonFrame` returned `null`, and the transport dropped
   * the frame in silence (`packages/transport/src/client.ts`), so **every** plugin on that machine
   * disappeared from the Store rather than one contribution failing to render. That was measured,
   * not assumed, and pinned here as the policy working as designed.
   *
   * It is not the design any more. `decodeDaemonEventTolerant` reads the roster per entry: the arm
   * is dropped, the rest of its package is kept, and the drop is reported with a category
   * (`MachinePluginUnreadable`) so the Store says what went missing. The reason is the one a policy
   * has to answer for: a third-party install is live, and "one bad manifest takes out every plugin
   * on the machine" is a failure whose blast radius grows with how many plugins a person has.
   *
   * The strict schema is still the wall it was -- the asserts below are what an unwrapped `parse`
   * does, and they must keep doing it, because that is what the *daemon* and the *registry* still
   * refuse a package by. Only the reader of a list is tolerant. The repair itself is covered in
   * `envelope.test.ts`, where the reader lives.
   */
  it("still refuses an unknown arm at the schema, while the roster reader keeps the packages around it", () => {
    const roster = [
      { manifest: { contributions: [editorContribution] }, enabled: true },
      { manifest: { contributions: [{ ...sectionContribution, kind: "panelSectionFromTheFuture" }] }, enabled: true },
    ];
    // The wall, unchanged: a bare array of the closed union refuses the unknown kind.
    expect(z.array(z.object({ manifest: z.object({ contributions: z.array(PluginContribution) }) })).safeParse(roster).success).toBe(false);
    // And a roster without it parses, so the failure is the unknown *kind* and nothing else.
    expect(z.array(z.object({ manifest: z.object({ contributions: z.array(PluginContribution) }) }))
      .safeParse([roster[0]]).success).toBe(true);
  });

  it("keeps `frame: native` on an editor only, not on a panel view (#1121)", () => {
    expect(PluginContribution.parse({ ...editorContribution, frame: "native" })).toMatchObject({ frame: "native" });
    // Stripped, not refused: see "strips a panel view's `frame`" below.
    expect(PluginContribution.parse({ ...viewContribution, frame: "native" })).not.toHaveProperty("frame");
  });

  it("rejects an unknown kind", () => {
    const r = PluginContribution.safeParse({ kind: "notarealkind", id: "x" });
    expect(r.success).toBe(false);
  });

  it("parses a theme that declares neither fonts nor a surface style", () => {
    const { fonts, surface, ...bare } = themeContribution;
    expect(PluginContribution.parse(bare)).toEqual(bare);
  });

  it("rejects CSS expressions in declarative theme colours", () => {
    const result = PluginContribution.safeParse({
      ...themeContribution,
      light: { ...midnightPalette, bg: "url(https://example.test/x)" },
    });
    expect(result.success).toBe(false);
  });

  it("rejects a colour that is not a hex literal", () => {
    for (const bg of ["rgb(0 0 0)", "black", "#fff", "#12345"]) {
      const result = PluginContribution.safeParse({ ...themeContribution, light: { ...midnightPalette, bg } });
      expect(result.success, bg).toBe(false);
    }
  });

  it("rejects a radius or surface length that is not a plain px/rem value", () => {
    for (const radius of ["12", "calc(1px + 2px)", "1em", "var(--radius)", "-4px"]) {
      expect(PluginContribution.safeParse({ ...themeContribution, radius }).success, radius).toBe(false);
    }
    const surface = { borderWidth: "2px", popShadow: "4px 4px 0 0 red" };
    expect(PluginContribution.safeParse({ ...themeContribution, surface }).success).toBe(false);
  });

  it("rejects an unknown density", () => {
    expect(PluginContribution.safeParse({ ...themeContribution, density: "huge" }).success).toBe(false);
  });

  it("rejects a font stack where a single family name is expected", () => {
    const fonts = { body: "Space Grotesk, serif" };
    expect(PluginContribution.safeParse({ ...themeContribution, fonts }).success).toBe(false);
  });
});

describe("plugin scope", () => {
  it("requires scope on editor, widget and service contributions, and has none on a theme", () => {
    const { scope: _editorScope, ...editor } = editorContribution;
    expect(PluginContributionEditor.safeParse(editor).success).toBe(false);
    expect(PluginContributionEditor.safeParse(editorContribution).success).toBe(true);
    const { scope: _serviceScope, ...service } = serviceContribution;
    expect(PluginContributionService.safeParse(service).success).toBe(false);
    expect(PluginContribution.safeParse({ kind: "widget", id: "w", title: "W", entry: "frame/w.html" }).success).toBe(false);
    expect(PluginContribution.safeParse({ kind: "widget", id: "w", title: "W", entry: "frame/w.html", scope: { min: "app", max: "app" } }).success).toBe(true);
    expect("scope" in PluginContributionTheme.shape).toBe(false);
  });

  it("refuses min above max", () => {
    expect(PluginScope.safeParse({ min: "session", max: "project" }).success).toBe(false);
    expect(PluginScope.safeParse({ min: "machine", max: "app" }).success).toBe(false);
    expect(PluginScope.safeParse({ min: "app", max: "session" }).success).toBe(true);
    expect(PluginScope.safeParse({ min: "project", max: "project" }).success).toBe(true);
  });

  it("declares frame, runtime and the downloads permission", () => {
    expect(PluginContributionEditor.safeParse({ ...editorContribution, frame: "native" }).success).toBe(true);
    expect(PluginContributionEditor.safeParse({ ...editorContribution, frame: "popup" }).success).toBe(false);
    expect(PluginContributionService.safeParse({ ...serviceContribution, runtime: "daemon" }).success).toBe(true);
    expect(PluginContributionService.safeParse({ ...serviceContribution, runtime: "wasm" }).success).toBe(false);
    expect(PluginPermission.safeParse("downloads").success).toBe(true);
  });

  it("declares the data and panel permissions, and still refuses one it does not know", () => {
    // The closed-enum tradeoff, restated as a test: the `data:*` values a plugin may ask for are
    // known, and a value this build has never heard of is refused rather than carried through. A
    // permission is a disclosure, and an unrecognised one disclosed as nothing would be worse than
    // an unreadable manifest.
    for (const value of ["panel", "data:sessions", "data:git", "data:files"]) {
      expect(PluginPermission.safeParse(value).success).toBe(true);
    }
    expect(PluginPermission.safeParse("data:everything").success).toBe(false);
    expect(PluginPermission.safeParse("data").success).toBe(false);
  });

  it("every bundled manifest parses under its namespaced id", async () => {
    const fs = await import("node:fs/promises");
    // The *directory* keeps its flat name; only the manifest's `id` is namespaced. Deriving one
    // from the other is the point: reading `plugins/<id>/` instead was an ENOENT on every row, so
    // the loop proved nothing, and asserting the id here is what pins the rename — a manifest that
    // fell back to a flat id fails the equality rather than quietly parsing.
    for (const dir of ["asset-studio", "desktop-pet", "zero-theme", "3d-previewer", "ui-studio", "godot-play", "gear-zero-sync"]) {
      const raw = JSON.parse(await fs.readFile(new URL(`../../../plugins/${dir}/manifest.json`, import.meta.url), "utf8"));
      const parsed = PluginManifest.safeParse(raw);
      expect(parsed.success, `${dir}: ${parsed.success ? "" : JSON.stringify(parsed.error.issues)}`).toBe(true);
      if (parsed.success) {
        expect(parsed.data.id, dir).toBe(`cadre.${dir}`);
        expect(validatePluginManifest(parsed.data), dir).toEqual([]);
      }
    }
  });
});

describe("PluginManifest", () => {
  it("parses a manifest with mixed contributions", () => {
    expect(PluginManifest.parse(assetStudioManifest)).toEqual(assetStudioManifest);
  });

  it("rejects an unknown permission", () => {
    const r = PluginManifest.safeParse({ ...assetStudioManifest, permissions: ["filesystem"] });
    expect(r.success).toBe(false);
  });

  it("rejects a plugin id over the bound", () => {
    const r = PluginManifest.safeParse({ ...assetStudioManifest, id: "x".repeat(129) });
    expect(r.success).toBe(false);
  });
});

describe("PluginManifest as a package manifest", () => {
  const base = {
    id: "cadre.asset-studio",
    name: "2D Asset Studio",
    version: "0.3.0",
    engines: { cadre: ">=0.2.0" },
    permissions: [],
    contributions: [{ kind: "editor", id: "cadre.asset-studio.editor", title: "2D", entry: "frame/asset-studio.editor.html", scope: { min: "project", max: "session" } }],
  };

  it("accepts a flat id and a publisher.name id, and refuses anything else", () => {
    expect(PluginManifest.safeParse(base).success).toBe(true);
    expect(PluginManifest.safeParse({ ...base, id: "cadre.asset-studio" }).success).toBe(true);
    for (const id of ["Asset", "a b", "a..b", ".a", "a.", "a/b", "a.b.c", "-a"]) {
      expect(PluginManifest.safeParse({ ...base, id }).success, id).toBe(false);
    }
  });

  it("requires a semver version and an engines.cadre range", () => {
    expect(PluginManifest.safeParse({ ...base, version: "0.3" }).success).toBe(false);
    expect(PluginManifest.safeParse({ ...base, version: "1.0.0-beta.1" }).success).toBe(true);
    // The Rust `semver` crate the daemon compares with refuses a leading zero; so does this.
    expect(PluginManifest.safeParse({ ...base, version: "01.0.0" }).success).toBe(false);
    // The pre-release tail is held to semver's own grammar for the same reason: dot-separated
    // identifiers, none empty, a numeric one with no leading zero. `semver::Version::parse` refuses
    // every one of these, and a version zod admits that Rust cannot parse is a package the Store
    // would list and the daemon could not compare.
    for (const version of ["1.0.0-01", "1.0.0-alpha..1", "1.0.0-.alpha", "1.0.0-alpha.", "1.0.0-", "1.0.0-alpha.01", "1.0.0-a+b"]) {
      expect(PluginManifest.safeParse({ ...base, version }).success, version).toBe(false);
    }
    for (const version of ["1.0.0-0", "1.0.0-alpha.1", "1.0.0-rc-1.0a", "1.0.0-0a.01b", "1.0.0-x.7.z.92"]) {
      expect(PluginManifest.safeParse({ ...base, version }).success, version).toBe(true);
    }
    const { engines: _dropped, ...withoutEngines } = base;
    expect(PluginManifest.safeParse(withoutEngines).success).toBe(false);
    expect(PluginManifest.safeParse({ ...base, engines: { cadre: "" } }).success).toBe(false);
  });

  it("constrains entries to frame/ and service/ file names", () => {
    const editor = (entry: string) => PluginManifest.safeParse({ ...base, contributions: [{ ...base.contributions[0], entry }] }).success;
    expect(editor("frame/x.html")).toBe(true);
    expect(editor("x.html")).toBe(false);
    expect(editor("frame/../x.html")).toBe(false);
    expect(editor("frame/a/b.html")).toBe(false);
    expect(editor("frame/x.js")).toBe(false);
  });

  it("declares its icon as a glyph and a tone, never a file name", () => {
    expect(PluginManifest.safeParse({ ...base, icon: { glyph: "canvas", tone: "violet" } }).success).toBe(true);
    // The file at the package root is discovered by the daemon and reported on the roster
    // (`MachinePluginState.iconFile`); a manifest naming one would be a manifest picking bytes.
    expect(PluginManifest.safeParse({ ...base, icon: "icon.svg" }).success).toBe(false);
    expect(PluginManifest.safeParse({ ...base, icon: { glyph: "canvas" } }).success).toBe(false);
    expect(PluginManifest.safeParse({ ...base, icon: { glyph: "sprite", tone: "violet" } }).success).toBe(false);
  });

  it("a node service names an entry and its methods; a daemon one may omit both", () => {
    // The shape is zod's; the cross-field rule is `validatePluginManifest`'s (see its comment for
    // why it is a function rather than a `.superRefine`). A manifest is good only when both agree.
    const scope = { min: "project", max: "session" };
    const service = (extra: object) => {
      const parsed = PluginManifest.safeParse({ ...base, contributions: [{ kind: "service", id: "x.service", name: "X", scope, ...extra }] });
      return { success: parsed.success && validatePluginManifest(parsed.data).length === 0 };
    };
    expect(service({ runtime: "daemon" }).success).toBe(true);
    expect(service({ runtime: "daemon", entry: "service/service.mjs" }).success).toBe(true);
    expect(service({ runtime: "node", entry: "service/service.mjs", methods: [{ name: "status", access: "read" }] }).success).toBe(true);
    expect(service({ runtime: "node", methods: [{ name: "status", access: "read" }] }).success).toBe(false);
    expect(service({ runtime: "node", entry: "service/service.mjs" }).success).toBe(false);
    expect(service({ runtime: "node", entry: "service/service.mjs", methods: [{ name: "status", access: "read", secrets: true }] }).success).toBe(true);
    expect(service({ runtime: "node", entry: "../service.mjs", methods: [] }).success).toBe(false);
    expect(service({ runtime: "native" }).success).toBe(false);
    expect(service({ runtime: "native", entry: "service/service.mjs", methods: [{ name: "status", access: "read" }] }).success).toBe(false);
    expect(service({ runtime: "native", entry: "bin/cadre-demo", methods: [{ name: "status", access: "read" }] }).success).toBe(true);
    expect(service({ runtime: "native", entry: "bin/cadre-demo", lifecycle: "eager", methods: [{ name: "status", access: "read" }] }).success).toBe(true);
    expect(service({ runtime: "node", entry: "bin/cadre-demo", methods: [{ name: "status", access: "read" }] }).success).toBe(false);
  });

  it("accepts Cordis-style provides, inject, and hooks declarations on manifests", () => {
    const parsed = PluginManifest.safeParse({
      ...base,
      provides: [{ service: "cadre.asset-studio.canvas", version: "1.0.0", description: "Canvas service" }],
      inject: [{ service: "cadre.fs.workspace", version: "^1.0.0" }, { service: "cadre.git-panel.status", version: "^1.0.0", optional: true }],
      hooks: ["service.before", "session.event"],
    });
    expect(parsed.success).toBe(true);
  });

  it("an absent runtime is a node service, so it needs an entry and methods too", () => {
    const scope = { min: "project", max: "session" };
    const service = (extra: object) => {
      const parsed = PluginManifest.safeParse({ ...base, contributions: [{ kind: "service", id: "x.service", name: "X", scope, ...extra }] });
      return { parsed: parsed.success, problems: parsed.success ? validatePluginManifest(parsed.data) : null };
    };
    expect(service({})).toEqual({ parsed: true, problems: expect.arrayContaining([expect.stringMatching(/entry/), expect.stringMatching(/methods/)]) });
    expect(service({ entry: "service/service.mjs", methods: [{ name: "status", access: "read" }] })).toEqual({ parsed: true, problems: [] });
  });

  it("validatePluginManifest names the contribution that broke the node-service rule", () => {
    const manifest = PluginManifest.parse({
      ...base,
      contributions: [...base.contributions, { kind: "service", id: "x.service", name: "X", scope: { min: "machine", max: "session" }, runtime: "node" }],
    });
    const problems = validatePluginManifest(manifest);
    expect(problems).toHaveLength(2);
    for (const problem of problems) expect(problem).toContain("contributions[1]");
    expect(problems.join("\n")).toMatch(/entry/);
    expect(problems.join("\n")).toMatch(/methods/);
  });
});

describe("the roster and the asset read", () => {
  it("MachinePluginState carries where a plugin came from and MachinePluginsResult lists broken directories", () => {
    const state = MachinePluginState.safeParse({
      manifest: { id: "a", name: "A", version: "1.0.0", engines: { cadre: "*" }, permissions: [], contributions: [] },
      enabled: false,
      installed: { version: "1.0.0", source: "bundled", installedAt: "2026-09-08T00:00:00Z", platform: "win32-x64" },
      shadowed: { version: "0.9.0" },
      iconFile: "icon.svg",
    });
    expect(state.success).toBe(true);
    const result = MachinePluginsResult.safeParse({
      type: "machine.plugins.result",
      machineId: "m",
      plugins: [],
      broken: [{ directory: "C:/x/plugins/foo/1.0.0", reason: "manifest.json: missing field engines" }],
      installing: ["b"],
    });
    expect(result.success).toBe(true);
  });

  /**
   * A category this build has not heard of must not cost the roster -- the whole reason the enum is
   * open rather than closed.
   *
   * Both fields carrying it ride a message a *newer daemon* produces, so a closed enum there would
   * be the defect this change fixes reintroduced by the field added to fix it: one new word in a
   * `broken[].category` fails `MachinePluginBroken`, then the `broken` array, then the whole
   * `machine.plugins.result` -- and every plugin on the machine disappears from the Store. Pinned
   * here because "we used `openEnum`" is a property of an expression, not of the message.
   */
  it("carries an unreadable category a newer daemon invented rather than refusing the roster", () => {
    const category = "signature-mismatch";
    expect(MachinePluginUnreadable.safeParse({ pluginId: "a", reason: category }).success).toBe(true);
    expect(PluginUnreadableReason.parse(category)).toBe(category);
    const result = MachinePluginsResult.safeParse({
      type: "machine.plugins.result",
      machineId: "m",
      plugins: [],
      broken: [{ directory: "a/1.0.0", reason: "the signature does not match", category }],
      unreadable: [{ pluginId: "b", reason: category }],
    });
    expect(result.success).toBe(true);
    // And a known member still lands as itself, so the tolerance did not cost the vocabulary.
    expect(PluginUnreadableReason.parse("incompatible-engines")).toBe("incompatible-engines");
  });

  it("reports only the icon file the daemon saw, and only the two root names", () => {
    const withIcon = (iconFile: unknown) =>
      MachinePluginState.safeParse({
        manifest: { id: "a", name: "A", version: "1.0.0", engines: { cadre: "*" }, permissions: [], contributions: [] },
        enabled: true,
        iconFile,
      }).success;
    expect(withIcon("icon.svg")).toBe(true);
    expect(withIcon("icon.png")).toBe(true);
    expect(withIcon("frame/icon.png")).toBe(false);
    expect(withIcon("icon.jpg")).toBe(false);
  });

  it("machine.plugins.asset.read names a machine, a plugin and a package-relative path", () => {
    expect(MachinePluginsAssetReadCmd.safeParse({ type: "machine.plugins.asset.read", machineId: "m", pluginId: "a", path: "frame/a.editor.html", requestId: "r" }).success).toBe(true);
    expect(MachinePluginsAssetReadCmd.safeParse({ type: "machine.plugins.asset.read", machineId: "m", pluginId: "a", path: "icon.svg", requestId: "r" }).success).toBe(true);
    expect(MachinePluginsAssetReadCmd.safeParse({ type: "machine.plugins.asset.read", machineId: "m", pluginId: "a", path: "../x", requestId: "r" }).success).toBe(false);
    expect(PLUGIN_ASSET_CHUNK).toBe("plugin.asset.chunk");
  });
});

describe("machine.plugins.read / setEnabled / result", () => {
  it("parses a read command", () => {
    const msg = { type: "machine.plugins.read", machineId: "m-1" };
    expect(MachinePluginsReadCmd.parse(msg)).toEqual(msg);
  });

  it("parses a setEnabled command", () => {
    const msg = {
      type: "machine.plugins.setEnabled",
      machineId: "m-1",
      pluginId: "cadre.asset-studio",
      enabled: true,
    };
    expect(MachinePluginsSetEnabledCmd.parse(msg)).toEqual(msg);
  });

  it("parses a result carrying disabled and enabled plugins", () => {
    const msg = {
      type: "machine.plugins.result",
      machineId: "m-1",
      revision: 3,
      plugins: [
        { manifest: assetStudioManifest, enabled: false },
        { manifest: assetStudioManifest, enabled: true },
      ],
    };
    expect(MachinePluginsResult.parse(msg)).toEqual(msg);
  });
});

describe("plugin.call / result / error", () => {
  it("parses a call scoped to a machine only", () => {
    const msg = {
      type: "plugin.call",
      context: { machineId: "m-1" },
      pluginId: "cadre.asset-studio",
      contributionId: "cadre.asset-studio.service",
      method: "generate",
      requestId: "r-1",
    };
    expect(PluginCall.parse(msg)).toEqual(msg);
  });

  it("parses a call scoped to a session", () => {
    const msg = {
      type: "plugin.call",
      context: { machineId: "m-1", sessionId: "s-1" },
      pluginId: "cadre.asset-studio",
      contributionId: "cadre.asset-studio.editor",
      method: "createAsset",
      params: { prompt: "a red sword" },
    };
    expect(PluginCall.parse(msg)).toEqual(msg);
  });

  it("parses a result, echoing the call's identity", () => {
    const msg = {
      type: "plugin.result",
      context: { machineId: "m-1" },
      pluginId: "cadre.asset-studio",
      contributionId: "cadre.asset-studio.editor",
      instanceId: "instance-1",
      requestId: "r-1",
      result: { url: "x" },
    };
    expect(PluginResult.parse(msg)).toEqual(msg);
  });

  it("parses an error, echoing the call's identity", () => {
    const msg = {
      type: "plugin.error",
      context: { machineId: "m-1" },
      pluginId: "cadre.asset-studio",
      contributionId: "cadre.asset-studio.editor",
      message: "unknown contribution",
    };
    expect(PluginError.parse(msg)).toEqual(msg);
  });
});

describe("machine.plugins.install / uninstall", () => {
  const install = (source: unknown) =>
    MachinePluginsInstallCmd.safeParse({ type: "machine.plugins.install", machineId: "m-1", source, requestId: "r-1" }).success;

  it("takes a registry entry, a URL or a local path as its source", () => {
    expect(install({ kind: "url", url: "https://x/y.tgz" })).toBe(true);
    expect(install({ kind: "path", path: "C:/x/y.tgz" })).toBe(true);
    expect(install({ kind: "registry", registry: "https://r", pluginId: "a", version: "1.0.0" })).toBe(true);
  });

  it("refuses a non-http URL, an unparseable registry version and an unknown kind", () => {
    expect(install({ kind: "url", url: "ftp://x/y.tgz" })).toBe(false);
    expect(install({ kind: "registry", registry: "https://r", pluginId: "a", version: "1.0" })).toBe(false);
    expect(install({ kind: "torrent", url: "https://x/y.tgz" })).toBe(false);
  });

  // A registry base is fetched by the daemon exactly as a `url` source is, so it carries the same
  // scheme guard: `z.string().url()` alone admits `file:` and `ftp:`, which would turn "where do I
  // resolve a plugin id" into "read this off the daemon's own disk" once the registry lands.
  it("refuses a registry that is not reached over http", () => {
    expect(install({ kind: "registry", registry: "file:///c:/r", pluginId: "a", version: "1.0.0" })).toBe(false);
    expect(install({ kind: "registry", registry: "ftp://r", pluginId: "a", version: "1.0.0" })).toBe(false);
  });

  it("names a package directory as plain segments under the plugins root, never a path out of it", () => {
    expect(PluginPackageDirectory.safeParse("hello-frame/1.0.0").success).toBe(true);
    for (const bad of ["../x", "/abs", "C:/abs", "a//b", "a/../b", ".hidden", ""]) {
      expect(PluginPackageDirectory.safeParse(bad).success, bad).toBe(false);
    }
  });

  it("uninstalls by plugin id or by directory, and rejects both together or neither", () => {
    const cmd = (rest: Record<string, unknown>) =>
      ({ type: "machine.plugins.uninstall", machineId: "m-1", requestId: "r-1", ...rest }) as MachinePluginsUninstallCmdMsg;
    expect(validateUninstall(cmd({ pluginId: "cadre.asset-studio" }))).toEqual([]);
    expect(validateUninstall(cmd({ directory: "asset-studio/1.0.0" }))).toEqual([]);
    expect(validateUninstall(cmd({ pluginId: "cadre.asset-studio", directory: "asset-studio/1.0.0" }))).toHaveLength(1);
    expect(validateUninstall(cmd({}))).toHaveLength(1);
  });
});

/**
 * `#1115`: every field a contribution arm declares must be read by a host path.
 *
 * # Why an exact field set rather than a behaviour test
 *
 * A test that drove the host would catch this defect where it was found — in the render — but only
 * for the fields somebody thought to drive, and the defect is precisely a field nobody drives. So
 * this asserts the *shape* of each arm instead: the exact key set, held against a literal. Adding a
 * field fails here until whoever adds it comes to this list, and the list's comment is where they
 * read what the field has to have before it may join.
 *
 * # What the removed fields were
 *
 * `PluginContributionPanelView`'s doc comment promised an opaque `input` a frame could carry and a
 * `cadre-plugin-bridge.open` message it could ask the host to open another instance with. Neither
 * was ever built — there is no `input` on the arm nor on `PluginPaneRef`, and no `open` message
 * anywhere in the repo — so the promise came out of the comment (the arm's key set never had it).
 * `panelSection.frame` *was* on the arm: it validated, and `PluginSectionFrame` never read it, so
 * `{"kind":"panelSection","frame":"native"}` parsed and then rendered a plain iframe with no signal
 * that the request had been dropped. That one is gone from `plugins.ts`, and the cases below are
 * what stop it coming back without an implementation behind it. `panelView.frame` followed it
 * (`#1121`) for the opposite reason: it was honoured, with a lifetime a panel view should not have.
 */
describe("a declared field is one a host reads", () => {
  /** The keys of an arm's schema, as the zod object declares them. */
  const keysOf = (arm: unknown): string[] =>
    Object.keys((arm as { shape: Record<string, unknown> }).shape).sort();

  it("declares exactly PanelSection's implemented fields", () => {
    /*
      `frame` is absent, and that is the assertion `#1115` asked for: a section is always a plain
      sandboxed iframe in host chrome, `frameKindOf` is never consulted on the section path, and a
      manifest declaring `native` here would be read by nothing. `panel`, `sizeHint`, `icon` and
      `entry` are each read by `pluginSummarySections` / the section frame / the daemon's file list.

      **If you are adding a field here:** it needs a host path that reads it, in the same change.
      A field a host silently ignores is worse than one that does not exist, because a plugin author
      writes against the schema and gets no error.
    */
    expect(keysOf(PluginContributionPanelSection)).toEqual([
      "entry", "icon", "id", "kind", "panel", "scope", "sizeHint", "title",
    ]);
    // And the negative, stated directly so a reader does not have to diff two lists to see it.
    expect(keysOf(PluginContributionPanelSection)).not.toContain("frame");
  });

  it("declares exactly PanelView's implemented fields, and `frame` is not one of them", () => {
    /*
      `frame` was here until `#1121`. It *was* read -- a view declaring `native` took the editor's
      retained-view path -- and that was the defect: a retained frame is hidden on a tab switch with
      its `MessagePort` and bridge session still live, an allowance made for Godot Play's native
      view, which is an editor. A panel view has no native view to keep alive, so it gets no such
      lifetime, and the field that granted it is gone. `frameKindOf` reads `frame` off an `editor`
      only, so an old daemon's roster that still carries the field is inert in the client as well.

      No `input`: see this block's header. Adding one is a protocol change with a host method behind
      it, not a field addition.
    */
    expect(keysOf(PluginContributionPanelView)).toEqual([
      "entry", "icon", "id", "kind", "scope", "title",
    ]);
    expect(keysOf(PluginContributionPanelView)).not.toContain("frame");
    expect(keysOf(PluginContributionPanelView)).not.toContain("input");
  });

  it("strips a panel view's `frame` rather than honouring it, so an old manifest keeps loading", () => {
    // The same choice, for the same reason, as the section's case below.
    const { frame: _frame, ...withoutFrame } = { ...viewContribution, frame: "native" };
    const parsed = PluginContribution.parse({ ...viewContribution, frame: "native" });
    expect(parsed).not.toHaveProperty("frame");
    expect(parsed).toEqual(withoutFrame);
  });

  it("strips a panel section's `frame` rather than honouring it, so an old manifest keeps loading", () => {
    /*
      The behavioural half, and the one that matters to a plugin author who used the field. A manifest
      written against the *old* schema — `{"kind":"panelSection","frame":"native"}` — keeps parsing:
      the field is not refused, and it is not honoured either. zod **strips** an unknown key rather
      than rejecting it (see `schema/README.md`'s "Why two artifacts"), so the field simply does not
      arrive on the parsed contribution.

      **Stripping rather than refusing is the deliberate choice here**, and the reason is the same
      one the permissive artifact exists for: a manifest that ships today keeps loading tomorrow.
      Refusing it would be the louder option, and it would break every installed package that had
      ever declared the field for no safety gain — the section was already rendering as a plain
      iframe, so nothing about what a person sees changes. What changes is that the outcome is now
      *defined* rather than incidental: before, the field was accepted and silently ignored by every
      host path; now it is accepted and explicitly absent, and the arm's doc comment says so.
    */
    const { frame: _frame, ...withoutFrame } = { ...sectionContribution, frame: "native" };
    expect(PluginContribution.safeParse(withoutFrame).success).toBe(true);
    expect(PluginContribution.safeParse({ ...sectionContribution, frame: "native" }).success).toBe(true);
    const parsed = PluginContribution.parse({ ...sectionContribution, frame: "native" });
    expect(parsed).not.toHaveProperty("frame");
    // And the stripped result is exactly the arm without the field, not a partial one.
    expect(parsed).toEqual(withoutFrame);
  });
});

describe("agentProvider", () => {
  const provider = (providerId: string) => ({
    providerId,
    label: "Example",
    productName: "Example",
    drivers: [{ id: "example", kind: "session", mode: "sdk", enabled: true, runtime: "native", entry: "bin/example-worker" }],
    capabilities: {},
  });
  const manifest = (id: string, ...contributions: unknown[]) =>
    PluginManifest.parse({ id, name: "P", version: "1.0.0", engines: { cadre: ">=0.2.0" }, permissions: [], contributions });
  const contribution = (providerId: string, version = "^1.0.0") => ({
    kind: "agentProvider",
    id: "p.provider",
    version,
    provider: provider(providerId),
  });

  it("is a contribution kind carrying a provider descriptor", () => {
    expect(PluginContribution.parse(contribution("claude")).kind).toBe("agentProvider");
    expect(PluginContribution.safeParse({ ...contribution("claude"), provider: { providerId: "claude" } }).success).toBe(false);
  });

  it("lets only cadre.<id> declare a built-in provider", () => {
    expect(validatePluginManifest(manifest("cadre.claude", contribution("claude")))).toEqual([]);
    expect(validatePluginManifest(manifest("acme.claude", contribution("claude")))).toEqual([
      "contributions[0] (p.provider): the built-in provider claude can only be declared by cadre.claude",
    ]);
  });

  it("namespaces any other provider under its plugin", () => {
    expect(validatePluginManifest(manifest("acme.agent", contribution("acme.agent.fast")))).toEqual([]);
    expect(validatePluginManifest(manifest("acme.agent", contribution("other.fast")))).toEqual([
      "contributions[0] (p.provider): a provider id must be namespaced under its plugin, as acme.agent.<name>",
    ]);
  });

  it("validates native vs daemon provider drivers", () => {
    const withDriver = (pluginId: string, providerId: string, driver: Record<string, unknown>) =>
      manifest(pluginId, {
        kind: "agentProvider",
        id: "p.provider",
        version: "^1.0.0",
        provider: { ...provider(providerId), drivers: [driver] },
      });

    expect(
      validatePluginManifest(
        withDriver("acme.agent", "acme.agent.fast", { id: "fast", kind: "session", mode: "sdk", enabled: true, runtime: "native" }),
      ),
    ).toEqual(['contributions[0] (p.provider): native driver "fast" must name its entry under bin/']);

    expect(
      validatePluginManifest(
        withDriver("cadre.claude", "claude", { id: "claude", kind: "session", mode: "sdk", enabled: true, runtime: "daemon", entry: "bin/nope" }),
      ),
    ).toEqual(['contributions[0] (p.provider): daemon driver "claude" must not name a native entry']);

    expect(
      validatePluginManifest(
        withDriver("acme.agent", "acme.agent.fast", { id: "fast", kind: "session", mode: "sdk", enabled: true }),
      ),
    ).toEqual(['contributions[0] (p.provider): third-party session driver "fast" must use runtime "native"']);
  });

  it("refuses a second provider and a contract range that does not admit 1.0.0", () => {
    expect(validatePluginManifest(manifest("cadre.codex", contribution("codex"), contribution("codex")))).toContain(
      "a package provides at most one agentProvider",
    );
    for (const range of ["^1.0.0", ">=1.0.0", " ^1.0.0 ", ">=0.9.0"]) {
      expect(validatePluginManifest(manifest("cadre.codex", contribution("codex", range))), range).toEqual([]);
    }
    // A bare version is refused rather than read: npm reads `1.0.0` as exact, Rust's semver as `^`.
    // The daemon's `the_agent_provider_range_grammar_matches_the_typescript` holds the same list.
    for (const range of ["^2.0.0", "^1.0", "~1.0.0", "^0.9.0", "1.0.0", ">=1.1.0", "^ 1.0.0", ">= 1.0.0", "^+1.0.0", "^1.0.0.0", "^18446744073709551615.0.0", ">=0.1000000000000000.0", ">=0.18446744073709551616.0"]) {
      expect(validatePluginManifest(manifest("cadre.codex", contribution("codex", range)))).toEqual([
        `contributions[0] (p.provider): ${range} does not admit cadre.agentProvider 1.0.0`,
      ]);
    }
  });
});

describe("agent tools on a service", () => {
  const tool = (overrides: Record<string, unknown> = {}) => ({
    name: "generate_image", method: "createAsset", access: "write", description: "Make an image.",
    inputSchema: { type: "object", properties: {} }, ...overrides,
  });
  const service = (runtime: "node" | "daemon", tools: unknown[]) => ({
    kind: "service", id: "p.service", name: "P", scope: { min: "session", max: "session" }, runtime,
    ...(runtime === "node" ? { entry: "service/p.mjs", methods: [{ name: "createAsset", access: "write" }, { name: "list", access: "read" }] } : {}),
    tools,
  });
  const manifest = (contribution: unknown) =>
    PluginManifest.parse({ id: "acme.p", name: "P", version: "1.0.0", engines: { cadre: ">=0.2.0" }, permissions: [], contributions: [contribution] });

  it("accepts tools on a daemon service, which states each tool's access itself", () => {
    expect(validatePluginManifest(manifest(service("daemon", [tool()])))).toEqual([]);
  });

  it("holds a node service's tools to the methods it declares, access included", () => {
    expect(validatePluginManifest(manifest(service("node", [tool(), tool({ name: "list_things", method: "list", access: "read" })])))).toEqual([]);
    expect(validatePluginManifest(manifest(service("node", [tool({ method: "missing" })])))).toEqual([
      "contributions[0] (p.service) tool generate_image: missing is not a method of this service",
    ]);
    expect(validatePluginManifest(manifest(service("node", [tool({ name: "sneaky", method: "createAsset", access: "read" })])))).toEqual([
      "contributions[0] (p.service) tool sneaky: createAsset is a write method, not read",
    ]);
  });

  it("refuses a repeated name and an input schema that is not an object", () => {
    const problems = validatePluginManifest(manifest(service("daemon", [tool(), tool({ inputSchema: { type: "string" } })])));
    expect(problems).toEqual([
      "contributions[0] (p.service) tool generate_image: a tool name is used twice in this package",
      "contributions[0] (p.service) tool generate_image: inputSchema must be a JSON Schema with \"type\": \"object\"",
    ]);
  });

  it("holds a name to snake_case the agent can be shown", () => {
    expect(PluginContribution.safeParse(service("daemon", [tool({ name: "x".repeat(32) })])).success).toBe(true);
    for (const bad of ["Generate", "generate-image", "1st", "", "x".repeat(33)]) {
      expect(PluginContribution.safeParse(service("daemon", [tool({ name: bad })])).success, bad).toBe(false);
    }
  });
});

describe("agent skills and prompts", () => {
  const manifest = (extra: Record<string, unknown>) =>
    PluginManifest.safeParse({ id: "acme.p", name: "P", version: "1.0.0", engines: { cadre: ">=0.2.0" }, permissions: [], contributions: [], ...extra });

  it("accepts skills and prompts named by convention, with no path to escape the package by", () => {
    const parsed = manifest({
      skills: [{ name: "game-art" }],
      prompts: [{ name: "sprite", title: "Make a sprite", description: "Generate a sprite.", argumentHint: "<what>" }],
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(validatePluginManifest(parsed.data)).toEqual([]);
  });

  it("holds a name to lowercase words joined by single dashes, at most 40 characters", () => {
    expect(manifest({ skills: [{ name: "a".repeat(40) }] }).success).toBe(true);
    for (const bad of ["Art", "game_art", "-art", "art-", "game--art", "../x", "a/b", "", "a".repeat(41)]) {
      expect(manifest({ skills: [{ name: bad }] }).success, bad).toBe(false);
      expect(manifest({ prompts: [{ name: bad, description: "d" }] }).success, bad).toBe(false);
    }
  });

  it("refuses a name used twice among skills, and separately among prompts", () => {
    const parsed = manifest({
      skills: [{ name: "art" }, { name: "art" }],
      prompts: [{ name: "art", description: "d" }, { name: "go", description: "d" }, { name: "go", description: "d" }],
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(validatePluginManifest(parsed.data)).toEqual([
        "skills art: a name is used twice in this package",
        "prompts go: a name is used twice in this package",
      ]);
    }
  });
});
