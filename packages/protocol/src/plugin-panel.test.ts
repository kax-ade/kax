import { describe, expect, it } from "vitest";
import { PluginPanelDocument } from "./plugin-panel.js";

describe("native plugin panel documents", () => {
  const document = (row: unknown) => ({ version: 1, blocks: [{ kind: "section", id: "files", title: "Files", rows: [row] }] });
  it("accepts rows and safe external links", () => {
    expect(PluginPanelDocument.safeParse(document({ id: "one", text: "PR", action: { url: "https://github.com/o/r/pull/1" } })).success).toBe(true);
  });
  it.each(["javascript:alert(1)", "file:///tmp/test", "data:text/html,test"])("refuses %s links", (url) => {
    expect(PluginPanelDocument.safeParse(document({ id: "one", text: "PR", action: { url } })).success).toBe(false);
  });
  it("refuses markup, styling and executable action fields", () => {
    for (const extra of [{ html: "<b>test</b>" }, { className: "fixed" }, { action: { method: "plugin.data.session.input", params: {} } }]) {
      expect(PluginPanelDocument.safeParse(document({ id: "one", text: "test", ...extra })).success).toBe(false);
    }
  });
  it("bounds the number of rows", () => {
    expect(PluginPanelDocument.safeParse({ version: 1, blocks: [{ kind: "section", id: "one", title: "test", rows: Array.from({ length: 257 }, () => ({ id: "row", text: "test" })) }] }).success).toBe(false);
  });
  it("rejects duplicate sibling IDs but permits a group and its child to share a name", () => {
    const section = { kind: "section", id: "git", title: "Git" };
    expect(PluginPanelDocument.safeParse({ version: 1, blocks: [section, section] }).success).toBe(false);
    expect(PluginPanelDocument.safeParse({ version: 1, blocks: [{ kind: "group", id: "git", title: "Git", sections: [section] }] }).success).toBe(true);
  });
  it("holds section, group and disclosure IDs to a slug, so fold keys cannot collide or throw", () => {
    for (const bad of ["a.b", "\uD800", "", "a b", "x".repeat(65)]) {
      expect(PluginPanelDocument.safeParse({ version: 1, blocks: [{ kind: "section", id: bad, title: "t" }] }).success).toBe(false);
      expect(PluginPanelDocument.safeParse({ version: 1, blocks: [{ kind: "group", id: bad, title: "t", sections: [] }] }).success).toBe(false);
    }
    // Row IDs are not part of a fold key and stay free-form.
    expect(PluginPanelDocument.safeParse(document({ id: "commit:abc.def", text: "x" })).success).toBe(true);
  });
});
