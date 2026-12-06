import { describe, expect, it } from "vitest";
import { PluginPanelDocument, PluginPanelResize } from "./plugin-panel.js";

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
  it("accepts version 2 with the built-in sections' marks, and no version this host does not know", () => {
    const row = { id: "g", text: "Build it", icon: "circle-check", emphasis: "struck", status: { message: "session.agent.planTaskDone" } };
    const v2 = { version: 2, blocks: [{ kind: "section", id: "plan", title: "Goals", badge: "1/2", rows: [row] }] };
    expect(PluginPanelDocument.safeParse(v2).success).toBe(true);
    expect(PluginPanelDocument.safeParse({ ...v2, version: 4 }).success).toBe(false);
    for (const emphasis of ["highlight", "struck", "muted"]) {
      expect(PluginPanelDocument.safeParse(document({ id: "r", text: "x", emphasis })).success, emphasis).toBe(true);
    }
    expect(PluginPanelDocument.safeParse(document({ id: "r", text: "x", emphasis: "bold" })).success).toBe(false);
  });
});

it("admits bounded section help on visible version 3 headings", () => {
  const section = { kind: "section", id: "commits", title: "Commits", help: "Partial history" };
  expect(PluginPanelDocument.safeParse({ version: 3, blocks: [section] }).success).toBe(true);
  expect(PluginPanelDocument.safeParse({ version: 2, blocks: [section] }).success).toBe(false);
  expect(PluginPanelDocument.safeParse({ version: 3, blocks: [{ ...section, heading: "hidden" }] }).success).toBe(false);
});

it("validates bounded panel section height reports", () => {
  expect(PluginPanelResize.safeParse({ height: 220 }).success).toBe(true);
  expect(PluginPanelResize.safeParse({ height: 0 }).success).toBe(true);
  expect(PluginPanelResize.safeParse({ height: -1 }).success).toBe(false);
  expect(PluginPanelResize.safeParse({ height: 10_001 }).success).toBe(false);
  expect(PluginPanelResize.safeParse({ height: Number.NaN }).success).toBe(false);
  expect(PluginPanelResize.safeParse({ height: Number.POSITIVE_INFINITY }).success).toBe(false);
  expect(PluginPanelResize.safeParse({ height: 220, extra: true }).success).toBe(false);
});
