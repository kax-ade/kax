# Kax logo

![Kax app icon](../../packages/client/src-tauri/icons/128x128.png)

The rising teal stroke crosses the slate leg of a **K**. The gap beside the stem
keeps the diagonals distinct at favicon size. The mark sits slightly right of
center to balance the heavier left side.

[app-icon.svg](../../packages/client/src-tauri/app-icon.svg) is the platform master.
The app icon uses slate `#131d20` and teal `#008da8` on white.
[KaxLogo.tsx](../../packages/client/src/components/chrome/KaxLogo.tsx) pairs the
same paths with custom KAX lettering on a transparent background. In dark mode
the lettering, stem and lower leg switch to `#eef5f5` and the rising stroke to `#80eaff`.

## Regeneration

Run `pnpm --filter @kax/client icons` for Windows, Linux, mobile, favicon and
browser install icons. The maskable PWA icon scales the master to 60% to stay
inside the safe circle. Windows uses a rounded white tile with transparent margins.

On macOS the same command also runs the Swift Dock renderer. It centers the master
at 82% of the 824/1024 Dock body. On other systems the script leaves the committed
`.icns` alone. For this revision all ten frames were updated on Windows using the
existing alpha masks and the same inset.

## Historical gear study

The separate study keeps its own copy of the former gear outline. To render it
from the repository root:

```sh
node packages/client/scripts/make-kax-mechanism-study.mjs ./dist/icon-study
```

The command writes static and animated SVGs to the chosen directory, relative to the current
directory if the path is not absolute. It refuses to overwrite existing preview files.
