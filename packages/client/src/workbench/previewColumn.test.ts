/**
 * What Split Editor does, as a table.
 *
 * The one rule worth stating twice: a press never closes a file. The button toggles a *column*,
 * and a column holding contents someone might not have saved is not the button's to take away -
 * so the only thing `close` can ever name is the placeholder.
 */

import { describe, expect, it } from "vitest";
import type { BuddyEditor, BuddySnapshot } from "./buddyLayout.js";
import { PREVIEW_PLACEHOLDER_RESOURCE, PREVIEW_PLACEHOLDER_TYPE_ID, planPreviewToggle } from "./previewColumn.js";

function session(id: string): BuddyEditor {
  return { key: `session:${id}`, sessionId: id };
}

function file(path: string): BuddyEditor {
  return { key: `file:${path}`, resource: `cadre://machine${path}` };
}

/** As `describe()` builds it: a reference, marked, and deliberately without a resource. */
function placeholder(key = "placeholder"): BuddyEditor {
  return { key, placeholder: true };
}

function snapshot(...groups: BuddyEditor[][]): BuddySnapshot {
  return { groups: groups.map((editors, index) => ({ key: `g${index}`, editors, activeKey: editors[0]?.key })) };
}

describe("planPreviewToggle", () => {
  it("opens the previewer when only a session is open", () => {
    expect(planPreviewToggle(snapshot([session("s1")]))).toEqual({ kind: "open" });
  });

  it("opens the previewer when nothing at all is open", () => {
    expect(planPreviewToggle(snapshot())).toEqual({ kind: "open" });
  });

  it("closes the previewer on a second press while it is empty", () => {
    expect(planPreviewToggle(snapshot([session("s1")], [placeholder()]))).toEqual({
      kind: "close",
      editorKeys: ["placeholder"],
    });
  });

  /*
   * Two placeholders is not a state anyone can produce deliberately - it takes a restore landing
   * on top of an open. It is still worth naming, because closing one of the two would leave a
   * press that visibly does nothing.
   */
  it("closes every placeholder, so a press is never a no-op", () => {
    const plan = planPreviewToggle(snapshot([session("s1")], [placeholder("a"), placeholder("b")]));
    expect(plan).toEqual({ kind: "close", editorKeys: ["a", "b"] });
  });

  /*
   * The answer names the file, not the column it is in. Which group holds it is read again at the
   * moment of acting (`buddyLayout.workbench.ts`), because the enforcement loop can move it
   * between the two - and a plan that carried a group key would then focus the chat.
   */
  it("focuses the previewer instead of closing it when a file is open", () => {
    expect(planPreviewToggle(snapshot([session("s1")], [file("/a.ts")]))).toEqual({
      kind: "focus",
      editorKey: "file:/a.ts",
    });
  });

  // The placeholder is transient (`planBuddyLayout` closes it), but a press can land in the frame
  // before that happens - and the file is what the user can lose, so the file decides.
  it("focuses rather than closes when a file sits beside the placeholder", () => {
    expect(planPreviewToggle(snapshot([session("s1")], [placeholder(), file("/a.ts")]))).toEqual({
      kind: "focus",
      editorKey: "file:/a.ts",
    });
  });

  // A file in the *session* group is a mis-drag the enforcement loop is about to correct - which
  // is exactly why the answer is the editor: whichever group holds it when the press lands is the
  // one the user's file is in, and that may not be this one any more.
  it("finds a reference wherever it currently is", () => {
    expect(planPreviewToggle(snapshot([session("s1"), file("/a.ts")]))).toEqual({
      kind: "focus",
      editorKey: "file:/a.ts",
    });
  });
});

describe("the placeholder's identity", () => {
  // Named here so that changing either one is a decision rather than a rename: the type id is what
  // `describe()` matches on, and the resource is a scheme no provider serves.
  it("is a type id and a resource no file system answers", () => {
    expect(PREVIEW_PLACEHOLDER_TYPE_ID).toBe("cadre.previewPlaceholder");
    expect(PREVIEW_PLACEHOLDER_RESOURCE).toBe("cadre-preview:/empty");
  });
});
