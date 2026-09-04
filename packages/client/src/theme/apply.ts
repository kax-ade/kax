import type { Mode } from "./resolve.js";

/**
 * The name of the meta tag that tells the host browser what colour the page is.
 *
 * Only consulted in browser mode - the Tauri shell paints its own titlebar from the window
 * decoration, not from this - but it is the same one line either way, so it is not worth branching
 * on `isTauri()`.
 */
const THEME_COLOR_META = 'meta[name="theme-color"]';

/**
 * Point the browser's own UI at the page's background.
 *
 * Created on demand rather than required in `index.html`: a bare `applyTheme` in a unit test has no
 * shell around it, and a missing tag should be one appended element rather than a thrown selector.
 */
function applyThemeColor(background: string | undefined): void {
  if (background === undefined) return;
  let meta = document.head.querySelector<HTMLMetaElement>(THEME_COLOR_META);
  if (meta === null) {
    meta = document.createElement("meta");
    meta.name = "theme-color";
    document.head.appendChild(meta);
  }
  meta.content = background;
}

export function applyTheme(
  vars: Record<string, string>,
  mode: Mode,
  root: HTMLElement = document.documentElement,
): void {
  for (const [key, value] of Object.entries(vars)) {
    root.style.setProperty(key, value);
  }
  root.dataset.mode = mode;
  // `[data-surface="pop"]` gates the pop shadow in `styles.css`; see `resolveSurface` in `resolve.ts`.
  root.dataset.surface = vars["--surface-style"] ?? "flat";
  root.classList.toggle("dark", mode === "dark");

  /*
    The half of theming the cascade cannot reach.

    Everything above is a custom property, and a custom property only ever colours what one of our
    own rules paints with it. The parts of the page the *user agent* paints - the caret, the
    internals of a form control (the native radios on the Providers page, and every checkbox),
    autofill's own highlight, and every scrollbar outside `.scrollbar-monaco` - read `color-scheme`
    and nothing else, and without it they are drawn light on a dark palette.

    The reported defect was worse than a caret and is worth keeping on the record: the app then had
    eleven native `<select>`s across eight files, and on Windows a dark theme opened a **white
    option list** on every one of them. Those are all `ui/select.tsx` now, whose menu is DOM we
    paint ourselves, so that particular symptom is gone by construction - which is why this comment
    no longer names it as the reason. The property is still set for everything above.

    Set from `mode` rather than from `prefers-color-scheme`, because `mode` is already the resolved
    answer - `bootstrap.ts` folds the OS preference in via `effectiveMode` before calling here, so a
    user who has pinned "light" against a dark OS gets light native chrome too. `styles.css` carries
    the same declaration on `:root`/`.dark` for the first paint that happens before this runs, the
    same way the `--accent` literals there cover the window before `resolve.ts` answers.
  */
  root.style.colorScheme = mode === "dark" ? "dark" : "light";

  /*
    `document.head`, not `root` - a `<meta>` has nowhere else to live. Callers that pass their own
    root are unit tests mounting into a detached `<div>`; they still get a real `document`, so this
    stays a plain write rather than a branch on which root was handed in.
  */
  applyThemeColor(vars["--background"]);
}
