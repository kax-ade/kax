/**
 * The MCP column's identity, kept apart from the pane so unit tests can import it without the
 * service graph — the same split `previewColumn.ts` makes for the previewer.
 */

/** The MCP pane's editor type id. `describe()` in `buddyLayout.workbench.ts` reads it. */
export const MCP_PANE_TYPE_ID = "cadre.mcpStatus";

/**
 * The pane's resource — **identity, not storage**, the same rule `SESSION_SCHEME` states. A scheme
 * no file system provider serves, so a stray attempt to read it fails loudly. Never carried into
 * buddy mode's per-session memory (I4): the pane follows the *active* session by itself, so it is
 * not a reference *of* any one session and must not be closed as one when the session changes.
 */
export const MCP_PANE_RESOURCE = "cadre-mcp:/status";

/** The command that opens (or focuses) the column, for the palette and the strip's button. */
export const OPEN_MCP_PANE_COMMAND = "cadre.mcp.open";
