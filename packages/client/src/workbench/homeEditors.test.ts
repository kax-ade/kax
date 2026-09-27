import { describe, expect, it } from "vitest";
import { keepsHomeAway } from "./homeEditors.js";
import { MCP_PANE_TYPE_ID } from "./mcpColumn.js";
import { SESSION_EDITOR_TYPE_ID } from "./panes.js";
import { PLUGIN_EDITOR_TYPE_ID } from "./pluginPane.js";
import { PREVIEW_PLACEHOLDER_TYPE_ID } from "./previewColumn.js";

describe("keepsHomeAway (#944)", () => {
  it("counts a file editor, which home would otherwise cover", () => {
    expect(keepsHomeAway({ typeId: "workbench.editors.files.fileEditorInput" }, "local")).toBe(true);
  });

  it("does not count a chat, the preview placeholder or the MCP pane, which are empty without a chat", () => {
    for (const typeId of [SESSION_EDITOR_TYPE_ID, PREVIEW_PLACEHOLDER_TYPE_ID, MCP_PANE_TYPE_ID]) {
      expect(keepsHomeAway({ typeId }, "local")).toBe(false);
    }
  });

  it("counts a plugin tab only in the connection it was opened in", () => {
    expect(keepsHomeAway({ typeId: PLUGIN_EDITOR_TYPE_ID, contextId: "local" }, "local")).toBe(true);
    expect(keepsHomeAway({ typeId: PLUGIN_EDITOR_TYPE_ID, contextId: "relay-1" }, "local")).toBe(false);
  });
});
