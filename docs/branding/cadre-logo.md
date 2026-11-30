# Cadre Logo

Cadre uses a compact mechanical assembly derived from Gear Zero's icon language. The central gear keeps Gear Zero's original path and proportions. A smaller copy meshes externally at the left, while a toothed internal ring gear frames the lower-right of the assembly. The mechanism expresses Cadre's coordination of multiple agents and machines without orbit rings or ornamental marks.

## Source and Geometry

The animated Gear Zero SVG remains the visual reference for the 1024 by 1024 canvas, slate mark, white tile, and 36 second gear cycle. The central and external gears reuse the original Gear Zero path. The internal ring has 28 inward-facing teeth and is positioned behind the main gear so the three components read as one mechanism at taskbar size.

`packages/client/src-tauri/app-icon.svg` is the static packaging master. `app-icon-animated.svg` is the separate SMIL preview asset. `packages/client/src/components/chrome/GearCadreLogo.tsx` draws the same mechanism inline with `currentColor` so it follows the light and dark application themes.

Generate or rebuild the two SVG masters with:

```sh
pnpm --filter @cadre/client cadre-mechanism
```

Then regenerate platform derivatives with:

```sh
pnpm --filter @cadre/client icons
```

The SVG remains the source of truth. PNG, ICO, and other platform files are generated derivatives; the animated SVG is never rasterised for packaging.

## Colors

| Surface | Mark |
| --- | --- |
| Light | `#131d20` on `#ffffff` |
| Dark UI | `#eef5f5` and `#80eaff` through the existing lockup theme |

Windows taskbar icons use the light slate mechanism on a compact white tile with transparent outer margins, matching Gear Zero's taskbar treatment.

The same command regenerates all platform derivatives, including the macOS `.icns`. The Dock
icon keeps Apple's 824-pixel continuous-corner grid and transparent margin rather than filling
the canvas.

## Design Provenance

The mechanism proposal was produced by the available `gpt-6.1-sol` Codex route. The requested Kimi and Gemini routes were attempted, but the current Codex account does not provide `kimi-k3.1-pro` or `gemini-4-argon`, so they did not produce proposals.

An alternate arrangement preserves the right-hand companion gear and the 24-tooth ring from
the design study. It is reference artwork and does not replace the packaging master. For example,
from the repository root:

```sh
node packages/client/scripts/make-cadre-mechanism-study.mjs ./dist/icon-study
```

The command writes static and animated SVGs to the chosen directory, relative to the current
directory if the path is not absolute. It refuses to overwrite existing preview files.
