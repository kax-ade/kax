import { reportWorkbenchProblem } from "./problems.js";

/**
 * Tab height, which is the one part of the restyle CSS cannot do.
 *
 * `--editor-group-tab-height` looks like the seam and is not: `EditorTabsControl` *writes* that
 * variable from a JavaScript constant, and `MultiEditorTabsControl.computeHeight()` returns the
 * same constant to the group's layout. Overriding the variable in CSS therefore moves the tabs
 * without moving the box the editor is laid out inside, and the content below ends up offset by
 * exactly the difference — a five-pixel overlap that looks like a rendering bug and is not one.
 *
 * So the constant itself is what has to change. Both readers go through it, so raising it keeps
 * the painted height and the measured height in agreement, which is the property that matters.
 *
 * **Written against `@codingame/monaco-vscode-api` 36.0.0.** This reaches past the public API into
 * `vscode/src/...`, which the package's `exports` map exposes but does not promise to keep stable.
 * That is why it is guarded rather than assumed: if the shape moves, the app keeps VS Code's own
 * height and says so, instead of throwing during boot or silently rendering clipped tabs.
 *
 * The `styleOverride` pair is deliberately left alone. Those values apply to tab bars inside a
 * `.style-override` container — an embedder hook this app does not use — and changing numbers
 * nothing reads would be noise.
 */
export const TAB_HEIGHT = 40;

/** The stock value, so the guard can tell "not yet patched" from "shape changed". */
const VSCODE_DEFAULT_TAB_HEIGHT = 35;

interface TabHeights {
  normal: number;
  compact: number;
  styleOverride: number;
  styleOverrideCompact: number;
}

/**
 * Raise the editor tab height before the workbench builds its first tabs control.
 *
 * Must run **before** `initialize()`: the constant is read when a control lays out, so a later
 * change would leave whichever groups already exist at the old height — a difference between two
 * halves of the same window, which is worse than not doing it at all.
 */
export async function applyTabHeight(): Promise<void> {
  let heights: Partial<TabHeights> | undefined;
  try {
    /**
     * Cast through `unknown` because `EDITOR_TAB_HEIGHT` is declared **private**. That is worth
     * stating rather than hiding behind the cast: this is not merely undocumented surface, it is
     * surface VS Code has marked as not-yours, and the only honest defence is that every read below
     * is guarded and the failure mode is "tabs stay 35px", not a broken window.
     */
    const mod = await import(
      "@codingame/monaco-vscode-api/vscode/vs/workbench/browser/parts/editor/editorTabsControl"
    ) as unknown as { EditorTabsControl?: { EDITOR_TAB_HEIGHT?: Partial<TabHeights> } };
    heights = mod.EditorTabsControl?.EDITOR_TAB_HEIGHT;
  } catch (err) {
    reportWorkbenchProblem("tabs keep their default height (editor tab control did not load)", err);
    return;
  }

  // `normal` missing, or already something other than the stock value, both mean this no longer
  // describes what it was written against. Leave it alone and say why.
  if (heights === undefined || typeof heights.normal !== "number") {
    reportWorkbenchProblem(
      "tabs keep their default height",
      new Error("VS Code's tab-height constants are not the shape this build expects"),
    );
    return;
  }
  if (heights.normal !== VSCODE_DEFAULT_TAB_HEIGHT && heights.normal !== TAB_HEIGHT) {
    reportWorkbenchProblem(
      "tabs keep their default height",
      new Error(
        `VS Code's default tab height is ${heights.normal}px, not the ${VSCODE_DEFAULT_TAB_HEIGHT}px `
        + "this restyle was measured against",
      ),
    );
    return;
  }
  heights.normal = TAB_HEIGHT;
}
