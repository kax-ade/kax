/**
 * The image viewer's identity, kept apart from the pane so `buddyLayout.workbench.ts` can read it
 * without the service graph — the split `mcpColumn.ts` makes for the MCP column.
 */

/** The image pane's editor type id. `describe()` in `buddyLayout.workbench.ts` reads it. */
export const IMAGE_PANE_TYPE_ID = "cadre.imageViewer";

/**
 * The scheme of an image tab's resource — **identity, not storage**, the rule `SESSION_SCHEME`
 * states. No filesystem provider serves it, so a stray attempt to read one fails loudly rather than
 * reading something. Never carried into buddy mode's per-session memory: an image opened from a chat
 * is a thing the reader chose to keep, and closing it on a session switch would undo that.
 */
export const IMAGE_PANE_SCHEME = "cadre-image";
