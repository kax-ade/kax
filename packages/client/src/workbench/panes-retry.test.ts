import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * What happens to the editor registries when a workbench start fails half way.
 *
 * `initSessionPanes()` writes three entries - the editor pane, the `cadre-session:` resolver and the
 * serializer - and *then* awaits sibling pane registrations, two `getService` calls and the editor
 * part's layout restore. The memo is deliberately dropped on rejection so a failure is never
 * cached, which means the next `openSessionEditor` re-runs the body and reaches those three writes
 * a second time.
 *
 * Only one of the three refuses a duplicate, and that is the one the report named: "Could not open
 * the new chat", then "A editor serializer with type ID 'cadre.sessionEditor' was already
 * registered." for the life of the page. The other two are quieter and worse - a second pane
 * descriptor and a second *exclusive* resolver for one scheme, one more set of each per retry.
 *
 * The registry mocks are not call recorders. They reproduce the three registries' real and
 * deliberately *different* behaviour, because the bug and the fix live entirely in that difference.
 * Read out of `@codingame/monaco-vscode-api@36.0.0` on 2026-09-02:
 *
 * - `registerEditorSerializer` -> `EditorFactoryRegistry` (`workbench/common/editor.js:417`), which
 *   throws that exact message on a duplicate id, and returns a disposable that deletes the entry.
 * - `registerEditorPane` -> `EditorPaneRegistry` (`workbench/browser/editor.js:51`), a plain
 *   `Map.set` keyed by a fresh descriptor object: no duplicate check at all.
 * - `registerEditor` -> `IEditorResolverService` behind `withReadyServices`
 *   (`service-override/tools/views.js:167`), which likewise never throws here.
 *
 * Its own file because those mocks replace the whole VS Code surface, which `panes.test.ts` -
 * module-level pure functions, no workbench - must not have.
 */

/** One live registration. Identity is the object, so disposing removes this one and no other. */
interface Entry {
  kind: "pane" | "resolver" | "serializer" | "markdown" | "preview" | "subagent";
  key: string;
}

/** Every registration currently held, across all three registries, in the order it was made. */
const registered: Entry[] = [];

function register(kind: Entry["kind"], key: string): { dispose(): void } {
  // The one registry that refuses a duplicate, and the one message the user saw.
  if (kind === "serializer" && registered.some((e) => e.kind === kind && e.key === key)) {
    throw new Error(`A editor serializer with type ID '${key}' was already registered.`);
  }
  registered.push({ kind, key });
  return {
    dispose() {
      // By key, like the registries: every one of these is a `Map.delete(typeId)` closure, so a
      // stale handle deletes whatever holds that id *now* rather than the entry it was handed
      // out for. A mock that matched on object identity would quietly make a double-dispose
      // harmless, which is the one thing `releaseRegistrations` exists to prevent.
      const at = registered.findIndex((e) => e.kind === kind && e.key === key);
      if (at >= 0) registered.splice(at, 1);
    },
  };
}

/** Which of the two async registrations is made to fail on its first attempt. */
let failFirst: "markdown" | "preview" | "subagent" | undefined;
/** Make the serializer throw once for a reason *other* than a duplicate, to fail mid-sequence. */
let failSerializerOnce = false;
const attempts = { markdown: 0, preview: 0, subagent: 0 };

vi.mock("./host.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./host.js")>()),
  isWorkbenchStarted: () => true,
}));

/*
  Both of these register something *before* they resolve, exactly as the real ones do. That is what
  makes the "a failed start releases what its sibling registered" assertion falsifiable: a mock that
  handed back an untracked no-op disposable would pass whether or not `panes.tsx` remembered it,
  which is the whole thing being tested.
*/
vi.mock("./markdownPane.js", () => ({
  registerMarkdownEditor: () => {
    attempts.markdown += 1;
    if (failFirst === "markdown" && attempts.markdown === 1) {
      return Promise.reject(new Error("markdown editor failed to register"));
    }
    return Promise.resolve(register("markdown", "cadre.markdownPreview"));
  },
}));

vi.mock("./previewPane.js", () => ({
  registerPreviewPane: () => {
    attempts.preview += 1;
    if (failFirst === "preview" && attempts.preview === 1) {
      return Promise.reject(new Error("preview pane failed to register"));
    }
    const handle = register("preview", "cadre.previewPlaceholder");
    return Promise.resolve({ open: async () => {}, dispose: () => handle.dispose() });
  },
}));

// The third sibling, mocked the same way and for the same reason - see `subagentPane.tsx`.
vi.mock("./subagentPane.js", () => ({
  registerSubagentPane: () => {
    attempts.subagent += 1;
    if (failFirst === "subagent" && attempts.subagent === 1) {
      return Promise.reject(new Error("subagent pane failed to register"));
    }
    const handle = register("subagent", "cadre.subagentEditor");
    return Promise.resolve({ open: async () => {}, dispose: () => handle.dispose() });
  },
  setSubagentLabelSource: () => {},
  refreshSubagentLabels: () => {},
}));

// The shell pane, the subagent pane's sibling (`shellPane.tsx`), mocked the same way and never made
// to fail here for the reason the MCP one below is not.
vi.mock("./shellPane.js", () => ({
  registerShellPane: () => {
    const handle = register("preview", "cadre.shellEditor");
    return Promise.resolve({ open: async () => {}, dispose: () => handle.dispose() });
  },
  refreshShellLabels: () => {},
}));

// The fourth sibling, mocked the same way: it registers before it resolves, so a failed start has to
// release it too. Never made to fail here — the ones above already exercise both orders of the race.
vi.mock("./mcpPane.js", () => ({
  registerMcpPane: () => {
    const handle = register("preview", "cadre.mcpStatus");
    return Promise.resolve({ open: async () => {}, dispose: () => handle.dispose() });
  },
}));

// The Review tab (`reviewPane.tsx`), mocked the same way and for the MCP pane's reason.
vi.mock("./reviewPane.js", () => ({
  registerReviewPane: () => {
    const handle = register("preview", "cadre.reviewEditor");
    return Promise.resolve({ open: async () => {}, dispose: () => handle.dispose() });
  },
}));

vi.mock("@codingame/monaco-vscode-views-service-override", () => ({
  EditorPane: class {
    constructor(..._args: unknown[]) {}
    dispose(): void {}
  },
  SimpleEditorInput: class {
    constructor(..._args: unknown[]) {}
    setName(_name: string): void {}
    onWillDispose(_listener: () => void): { dispose(): void } {
      return { dispose() {} };
    }
    dispose(): void {}
  },
  RegisteredEditorPriority: { exclusive: "exclusive" },
  ConfirmResult: { SAVE: 0, DONT_SAVE: 1, CANCEL: 2 },
  isEditorPartVisible: () => true,
  registerEditorPane: (typeId: string) => register("pane", typeId),
  registerEditor: (glob: string) => register("resolver", String(glob)),
  registerEditorSerializer: (typeId: string) => {
    if (failSerializerOnce) {
      failSerializerOnce = false;
      throw new Error("serializer registry rejected the write");
    }
    return register("serializer", typeId);
  },
}));

/*
  A function declaration, not a `const`: the `vi.mock` below is hoisted above every `const` in this
  file, so a factory closing over one would read it in its temporal dead zone. `beforeEach` re-mocks
  through this same builder, which is what makes the chunk-failure case below safe to write - its
  override is reinstalled for the next case whether it passed or threw.
*/
function workbenchApi() {
  return {
    IEditorService: Symbol("IEditorService"),
    IEditorGroupsService: Symbol("IEditorGroupsService"),
    IDialogService: Symbol("IDialogService"),
    GroupsArrangement: { MAXIMIZE: 1 },
    getService: async (id: symbol) =>
      String(id).includes("Groups")
        ? {
            groups: [], mainPart: { whenRestored: Promise.resolve() },
            onDidAddGroup: () => ({ dispose() {} }),
            onDidRemoveGroup: () => ({ dispose() {} }),
          }
        : { activeEditor: undefined },
  };
}

vi.mock("@codingame/monaco-vscode-api", workbenchApi);

/** Pane, resolver, serializer, markdown, preview, subagent, shell, MCP, the plugin pane with its serializer, and the Review pane - one complete start. */
const FULL_START = 11;

/*
  The default 5s is not enough for this file when the suite runs it beside 240 others.

  Every case re-imports `panes.tsx` after `vi.resetModules()`, so the module graph is transformed
  and executed *inside* the test body rather than at collection, and the first case does it twice -
  the retry is the whole point. Alone the file takes ~4.5s; under contention the first case alone
  passed 5s.

  Worth raising rather than working around, because timing out here is not a clean failure: the
  abandoned attempt keeps running into the *next* case's registry and hands it a duplicate id,
  which reads exactly like the bug under test. The one that timed out is then not even the one that
  goes red.
*/
vi.setConfig({ testTimeout: 30_000 });

describe("a workbench start that fails after the registry writes", () => {
  beforeEach(() => {
    registered.length = 0;
    attempts.markdown = 0;
    attempts.preview = 0;
    attempts.subagent = 0;
    failFirst = "markdown";
    failSerializerOnce = false;
    vi.resetModules();
    // Undoes whatever the previous case left mocked, including a case that threw before it could.
    vi.doMock("@codingame/monaco-vscode-api", workbenchApi);
  });

  afterEach(() => {
    vi.resetModules();
  });

  /** The reported bug, reproduced: without the fix this test throws the user's message verbatim. */
  it("lets the next attempt run instead of dying on the registrations it left behind", async () => {
    const { initSessionPanes } = await import("./panes.js");

    await expect(initSessionPanes()).rejects.toThrow("markdown editor failed to register");

    const api = await initSessionPanes();
    expect(typeof api.openSession).toBe("function");
    // Held once by the attempt that succeeded - not twice, which is a duplicate exclusive resolver
    // for `cadre-session:`, and not zero, which is a cleanup that swept the live start away too.
    expect(registered).toHaveLength(FULL_START);
  });

  /** The mechanism underneath it, alone, so that a regression says *why* and not only where. */
  it("releases every registry write the failed attempt made", async () => {
    const { initSessionPanes } = await import("./panes.js");

    await expect(initSessionPanes()).rejects.toThrow("markdown editor failed to register");
    expect(registered).toEqual([]);
  });

  /**
   * The sibling that *succeeded* is the easy one to forget. Both are started together and awaited
   * at the bottom, so when the markdown editor rejects the previewer has still registered itself -
   * and awaiting the two in sequence would drop that handle on the floor rather than release it.
   */
  it("releases the sibling registration that landed while the other one was failing", async () => {
    failFirst = "preview";
    const { initSessionPanes } = await import("./panes.js");

    await expect(initSessionPanes()).rejects.toThrow("preview pane failed to register");
    expect(registered).toEqual([]);
  });

  it("releases the other two siblings when the subagent pane is the one that fails", async () => {
    failFirst = "subagent";
    const { initSessionPanes } = await import("./panes.js");

    await expect(initSessionPanes()).rejects.toThrow("subagent pane failed to register");
    expect(registered).toEqual([]);
  });

  /**
   * The same defect one layer up. The three writes were one array literal, which evaluates every
   * element before anything can hold a single result - so a throw from the last of them stranded
   * the pane and the resolver with no handle to release them by.
   */
  it("does not strand the earlier writes when a later one throws", async () => {
    failFirst = undefined;
    failSerializerOnce = true;
    const { initSessionPanes } = await import("./panes.js");

    await expect(initSessionPanes()).rejects.toThrow("serializer registry rejected the write");
    expect(registered).toEqual([]);

    await expect(initSessionPanes()).resolves.toBeDefined();
    expect(registered).toHaveLength(FULL_START);
  });

  /**
   * The failure that arrives before there is anything named to release.
   *
   * The two panes above are started first and register as they resolve, but the workbench module
   * they all need is loaded after them - so a chunk that does not arrive rejects with two live
   * registrations and not one of this function's own. Nothing downstream can clean that up,
   * because nothing downstream runs.
   */
  it("releases what the earlier panes registered when the chunk never arrives", async () => {
    failFirst = undefined;
    /*
      `doMock` rather than the hoisted `vi.mock` above, and re-mocked back afterwards. A hoisted
      factory is invoked once and its module cached for the worker - `vi.resetModules()` clears the
      module graph but not the mock registry - so a flag inside it is read by the first case to
      import it and by no other. `doMock` replaces the factory for the imports that follow it, and
      `beforeEach` puts the working one back.
    */
    vi.doMock("@codingame/monaco-vscode-api", () => {
      throw new Error("workbench chunk failed to load");
    });
    const { initSessionPanes } = await import("./panes.js");

    // Vitest wraps a throwing factory in its own message, so the assertion that carries the weight
    // is the one below: two panes registered before the import, and neither is still held.
    await expect(initSessionPanes()).rejects.toThrow();
    expect(registered).toEqual([]);
  });

  /**
   * The hazard that keyed disposal creates, and the reason cleanup empties its list as it runs.
   *
   * A handle from a start that has since been disposed still names a *type id*, and the registry
   * now holds a live entry under that id belonging to a later start. Disposing the stale handle a
   * second time therefore unregisters the running workbench - the same "could not open the new
   * chat" the fix is about, arrived at from the other direction.
   *
   * Falsifiable: make `releaseRegistrations` a plain walk instead of `splice(0)` and the second
   * `dispose()` below empties the live registry.
   */
  it("does not let a stale dispose() take out the start that replaced it", async () => {
    failFirst = undefined;
    const { initSessionPanes } = await import("./panes.js");

    const first = await initSessionPanes();
    first.dispose();
    expect(registered).toEqual([]);

    // Dropping the memo is what lets this one run at all, and it re-registers every id.
    await initSessionPanes();
    expect(registered).toHaveLength(FULL_START);

    first.dispose();
    expect(registered).toHaveLength(FULL_START);
  });

  /**
   * The assumption the four cases above are built on, pinned where it is stated rather than
   * assumed. This one exercises the model in this file, not `panes.tsx`: it says that "disposed"
   * really does mean "unregistered, and registrable again", which is what makes releasing a failed
   * attempt's writes a fix rather than a way to lose the pane. If the real registry ever stopped
   * behaving this way the four above would still pass while the product broke, so the model is
   * written down here with its source anchored in the header.
   */
  it("models a disposed registration as unregistered, so a retry can re-register", () => {
    const handle = register("serializer", "cadre.sessionEditor");
    expect(() => register("serializer", "cadre.sessionEditor")).toThrow("was already registered");
    handle.dispose();
    expect(() => register("serializer", "cadre.sessionEditor")).not.toThrow();
  });
});
