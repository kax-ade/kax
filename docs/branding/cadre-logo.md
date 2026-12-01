# Cadre Logo

Cadre preserves Gear Zero's original nine-tooth gear as the entire icon silhouette. All orbit rings are removed. A three-node coordination hub is engraved into the solid upper face: one shared hub connects two endpoints, representing the control plane linking people, agents, and machines. The engraving is transparent negative space, not a third color.

## Source and Geometry

Reference: Gear Zero commit `7a2a225c`. The original gear contour comes from `src/renderer/index.html`, `clipPath#app-loader-gear-shape`. Its SHA-256 is `a03daabde5d7cd19566e2e51eeaa80c9b72d070a5506a18cf87724c68bb9cc1a`. The original 47-unit circular counter, solid upper portion, lower outer outline, and inner outline remain. The solid/outline boundary retains the original slope after removing the ring.

The surface pattern connects nodes at (-41, -46), (0, -67), and (41, -46), with rounded 3.5-unit traces and 4-unit node radii. A mask subtracts the pattern from the gear. A 212-unit square lets the gear occupy roughly 94% of the icon instead of reserving space for exterior decoration.

`packages/client/src-tauri/app-icon.svg` is the platform master. `GearCadreLogo.tsx` uses matching paths and unique SVG IDs.

## Colors

| Ground | Mark | GEAR | CADRE (same as ZERO) |
| --- | --- | --- | --- |
| Light | `#131d20` | `#131d20` | `#0a7390` |
| Dark | `#ffffff` | `#eef5f5` | `#80eaff` |

Windows taskbar icons use the light-theme slate mark on a white tile with transparent outer margins, matching Gear Zero's treatment. The rounded square occupies 944/1024 of the canvas with a 212-unit corner radius, enlarged for Windows taskbar sizing; the master artwork occupies 94% of that tile. The center and engraved pattern reveal white. Other platform icons use the light mark on white. The app lockup follows light/dark mode; the engraving reveals its background in either mode.

## Design Provenance

The November 3, 2026 surface-pattern revision directly edits the existing gear vectors. No image model was used for the production artwork.

## Regeneration

Run `pnpm --filter @cadre/client icons` to update Windows, Linux, mobile, favicon, and browser install icons. The maskable PWA asset centers the master at 60% scale inside its safe circle. On macOS the command also runs the Swift Dock renderer, which draws the master at 82% of the 824/1024 Dock body. Windows-generated macOS frames preserve the approved alpha masks and use the same inset in every PNG and ARGB frame.

## Reference Study

An alternate arrangement preserves the right-hand companion gear and the 24-tooth ring from
the design study. It is reference artwork and does not replace the packaging master. For example,
from the repository root:

```sh
node packages/client/scripts/make-cadre-mechanism-study.mjs ./dist/icon-study
```

The command writes static and animated SVGs to the chosen directory, relative to the current
directory if the path is not absolute. It refuses to overwrite existing preview files.
