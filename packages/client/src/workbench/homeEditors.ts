import { MCP_PANE_TYPE_ID } from "./mcpColumn.js";
import { SESSION_EDITOR_TYPE_ID } from "./panes.js";
import { PLUGIN_EDITOR_TYPE_ID } from "./pluginPane.js";
import { PREVIEW_PLACEHOLDER_TYPE_ID } from "./previewColumn.js";

/**
 * Whether an open editor keeps the workspace's home page away (#944).
 *
 * Home is what the editor area shows when it is empty, drawn as an opaque overlay with no back. So
 * **any editor that is content** closes it: a file opened with no chat (Quick Open in a project with
 * nothing running) would otherwise sit under it out of reach. That was already true locally, and
 * opening home in shared workspaces too made it reachable there.
 *
 * Not content, and so not counted:
 * - a chat, because `activeSessionId` already speaks for it;
 * - the preview placeholder and the MCP pane, each an empty state of its own without a chat. The
 *   MCP pane outlives a session switch on purpose, and counting it would keep home off an editor
 *   that shows nothing.
 *
 * A plugin tab counts only in the connection it was opened in.
 */
export function keepsHomeAway(editor: { typeId: string; contextId?: unknown }, activeContextId: string): boolean {
  if (editor.typeId === PLUGIN_EDITOR_TYPE_ID) return editor.contextId === activeContextId;
  return !NOT_CONTENT.has(editor.typeId);
}

const NOT_CONTENT: ReadonlySet<string> = new Set([SESSION_EDITOR_TYPE_ID, PREVIEW_PLACEHOLDER_TYPE_ID, MCP_PANE_TYPE_ID]);
