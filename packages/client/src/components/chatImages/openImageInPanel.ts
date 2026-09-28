import type { GalleryImage } from "./source.js";

/**
 * Put an image in a right-panel tab, or focus the tab already showing it.
 *
 * Dynamic for the reason `openMcp.ts` gives: the pane module reaches into the workbench at load, and
 * the tiles that call this render in jsdom suites with no business loading VS Code. A failure is
 * reported rather than swallowed — the reader clicked, and no tab appearing says nothing on its own.
 */
export async function openImageInPanel(image: GalleryImage): Promise<void> {
  const [{ reportWorkbenchProblem }, { t }] = await Promise.all([
    import("../../workbench/problems.js"),
    import("../../i18n/index.js"),
  ]);
  try {
    const { registerImagePane } = await import("../../workbench/imagePane.js");
    await (await registerImagePane()).open(image);
  } catch (error) {
    reportWorkbenchProblem(t("session.images.openInPanelFailed"), error);
  }
}
