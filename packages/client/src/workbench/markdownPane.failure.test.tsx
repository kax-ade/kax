/**
 * #750 row 7: when the markdown preview's view-mode controls fail to register, the user is told —
 * with a reload — rather than the Source / Preview buttons simply never appearing.
 *
 * The registration only runs with a started workbench, so the start is faked and the views override
 * is stubbed down to the three registrations that happen before the failing step. The failure
 * itself is real: the VS Code service graph was never initialised, so the service lookup the
 * view-mode step awaits rejects.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./host.js", async () => ({
  ...(await vi.importActual<typeof import("./host.js")>("./host.js")),
  isWorkbenchStarted: () => true,
}));

vi.mock("@codingame/monaco-vscode-views-service-override", () => {
  const disposable = { dispose: () => {} };
  class EditorPane {}
  class SimpleEditorInput {
    constructor(public resource: unknown) {}
    setName(): void {}
  }
  return {
    EditorPane,
    SimpleEditorInput,
    RegisteredEditorPriority: { builtin: "builtin", option: "option", default: "default" },
    registerEditor: () => disposable,
    registerEditorPane: () => disposable,
    registerEditorSerializer: () => disposable,
  };
});

import { MARKDOWN_VIEW_MODES_UNAVAILABLE, registerMarkdownEditor } from "./markdownPane.js";
import { resetWorkbenchProblems, workbenchProblems } from "./problems.js";

describe("markdown view modes that fail to register", () => {
  afterEach(() => {
    resetWorkbenchProblems();
    vi.restoreAllMocks();
  });

  it("raises a card offering a reload", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await registerMarkdownEditor().catch(() => undefined);
    await vi.waitFor(() => {
      const problem = workbenchProblems().find((held) => held.id === MARKDOWN_VIEW_MODES_UNAVAILABLE);
      expect(problem?.offerReload).toBe(true);
    }, { timeout: 10_000 });
  });
});
