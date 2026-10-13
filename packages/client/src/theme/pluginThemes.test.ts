import { describe, expect, it, vi } from "vitest";
import type { MachinePluginStateMsg, PluginContributionThemeMsg } from "@cadre/protocol";
import { BUILTIN_THEMES } from "./builtins/index.js";
import {
  BUTTON_HOVER_DARKEN,
  MIN_BODY_TEXT_CONTRAST,
  composite,
  contrastRatio,
  paletteContrastFailures,
  parseColor,
} from "./contrast.js";
import { mergeThemes } from "./load.js";
import { pluginThemeId, pluginThemeOf, pluginThemes } from "./pluginThemes.js";
import { ZERO_THEME_PLUGIN } from "./pluginThemes.fixture.js";
import { resolveTheme } from "./resolve.js";

const ZERO = ZERO_THEME_PLUGIN.manifest.contributions[0] as Extract<PluginContributionThemeMsg, { kind: "theme" }>;

describe("pluginThemeId", () => {
  it("turns a dotted contribution id into a kebab-case theme id, keeping the plugin's namespace", () => {
    expect(pluginThemeId("cadre.zero-theme.zero")).toBe("cadre-zero-theme-zero");
    expect(pluginThemeId("Acme.Night Sky")).toBe("acme-night-sky");
  });
});

describe("pluginThemeOf", () => {
  it("converts a contribution near-identically, with the plugin as author", () => {
    const theme = pluginThemeOf("cadre.zero-theme", ZERO);
    expect(theme).toMatchObject({
      id: "cadre-zero-theme-zero",
      name: "Gear Zero",
      author: "cadre.zero-theme",
      radius: "12px",
      density: "comfortable",
      light: ZERO.light,
      dark: ZERO.dark,
      fonts: { display: "Space Grotesk", body: "Space Grotesk", mono: "Space Mono" },
      surface: { borderWidth: "2px", popShadow: "4px" },
    });
  });

  it("drops a recommended font this build does not bundle rather than emitting its name", () => {
    const theme = pluginThemeOf("acme", { ...ZERO, fonts: { body: "Comic Sans MS", mono: "Space Mono" } });
    expect(theme?.fonts).toEqual({ mono: "Space Mono" });
    expect(pluginThemeOf("acme", { ...ZERO, fonts: { body: "Comic Sans MS" } })?.fonts).toBeUndefined();
  });

  it("warns and yields nothing for a contribution the client schema refuses", () => {
    const onWarn = vi.fn();
    // The protocol never lets this through, but the client's schema is the one `resolveTheme` trusts.
    const broken = { ...ZERO, density: "huge" } as unknown as PluginContributionThemeMsg;
    expect(pluginThemeOf("acme", broken, onWarn)).toBeUndefined();
    expect(onWarn).toHaveBeenCalledWith(expect.stringContaining('Theme "cadre.zero-theme.zero" from plugin "acme"'));
  });
});

describe("pluginThemes", () => {
  const roster: MachinePluginStateMsg[] = [
    { ...ZERO_THEME_PLUGIN, enabled: true },
    {
      manifest: {
        id: "cadre.asset-studio", name: "Asset Studio", version: "0.2.0", engines: { cadre: "*" }, permissions: ["network", "storage"],
        contributions: [{ kind: "editor", id: "cadre.asset-studio.editor", title: "Asset Studio", entry: "frame/asset-studio.editor.html", scope: { min: "project", max: "session" } }],
      },
      enabled: true,
    },
  ];

  const manifests = roster.map((plugin) => plugin.manifest);

  it("offers the theme of an installed plugin and nothing for other contribution kinds", () => {
    expect(pluginThemes(["cadre.zero-theme", "cadre.asset-studio"], manifests).map((t) => t.id)).toEqual(["cadre-zero-theme-zero"]);
  });

  it("offers nothing for an uninstalled plugin, and nothing before the set was recorded", () => {
    expect(pluginThemes(["cadre.asset-studio"], manifests)).toEqual([]);
    expect(pluginThemes(undefined, manifests)).toEqual([]);
  });

  it("reads the real bundled manifests by default", () => {
    expect(pluginThemes(["cadre.zero-theme"]).map((t) => t.id)).toEqual(["cadre-zero-theme-zero"]);
  });

  it("loses to a built-in of the same id when merged, as a user theme does", () => {
    const shadow = { ...ZERO, id: "quiet.editorial" };
    const [theme] = pluginThemes(["cadre.zero-theme"], [{ ...ZERO_THEME_PLUGIN.manifest, contributions: [shadow] }]);
    expect(theme?.id).toBe("quiet-editorial");
    const merged = mergeThemes(BUILTIN_THEMES, [theme!]);
    expect(merged.filter((t) => t.id === "quiet-editorial")).toEqual([BUILTIN_THEMES.find((theme) => theme.id === "quiet-editorial")]);
  });
});

/**
 * The bundled manifest held to the same floors as the built-ins (`builtins/builtins.test.ts`).
 *
 * The site's own palette does not pass them: white on its `#2a78d6` measures 4.42 against the 4.5
 * primary-button label floor, its warning amber 3.29 on paper, its red 4.40. The manifest carries
 * the adjusted values (`#2368c4`, `#8a6400`, `#b8323d`) and this is what keeps them adjusted.
 */
describe("the Zero theme's palette", () => {
  const theme = pluginThemeOf("cadre.zero-theme", ZERO)!;

  for (const mode of ["light", "dark"] as const) {
    it(`clears every contrast floor in ${mode} mode`, () => {
      expect(paletteContrastFailures(theme[mode])).toEqual([]);
    });

    it(`keeps the primary button's label legible while hovered in ${mode} mode`, () => {
      const p = theme[mode];
      const accent = parseColor(p.accent);
      const label = parseColor(p.accentFg);
      if (!accent || !label) throw new Error(`${mode}: accent or accentFg is unreadable`);
      // `composite(black, 1 - keep, accent)` is what `color-mix(accent X%, #000)` paints -- see builtins.test.ts.
      const hovered = composite({ r: 0, g: 0, b: 0 }, 1 - BUTTON_HOVER_DARKEN, accent);
      expect(contrastRatio(label, hovered)).toBeGreaterThanOrEqual(MIN_BODY_TEXT_CONTRAST);
    });

    it(`resolves in ${mode} mode to a pop surface with the border colour in the shadow`, () => {
      const vars = resolveTheme(theme, mode);
      expect(vars["--background"]).toBe(theme[mode].bg);
      expect(vars["--surface-border-width"]).toBe("2px");
      expect(vars["--shadow-pop"]).toBe("4px 4px 0 0 var(--border)");
      expect(vars["--surface-style"]).toBe("pop");
    });
  }
});
