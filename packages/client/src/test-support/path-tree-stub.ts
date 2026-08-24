import { vi } from "vitest";
import type { PathTreeHandle, PathTreeOptions } from "../components/pathTree.js";

/**
 * **`createPathTree`, stood in for, because jsdom cannot render the real one.**
 *
 * `PathPicker`'s tree is VS Code's `AsyncDataTree`, which sits on a virtualized `ListView`: it asks
 * layout how tall its viewport is, jsdom answers 0, and it renders **zero rows**. Measured, and not
 * worked around -- faking `clientHeight`, `clientWidth` and `getBoundingClientRect` on the host still
 * produced nothing, because the widget measures children it generates itself. The tree's own
 * behaviour is therefore covered in Playwright (`e2e/path-picker.spec.ts`), where layout is real.
 *
 * What this preserves is everything *around* the widget: the dialog, the dotfile toggle, the
 * selection line, the enablement of `Select`, and the callback the caller gets. Those are the parts
 * `MachineSettingsModal` and `AddProjectDialog` are actually asserting about, and mocking
 * `PathPicker` wholesale would have thrown them away along with the widget.
 *
 * The stub selects whatever `reveal` was pointed at, which is what the real tree does on open -- so a
 * test that clicks `Browse…` and then `Select` gets the picker's opening directory, exactly as it did
 * when the picker was a flat list standing in one directory at a time.
 */
export function stubPathTree() {
  const calls: PathTreeOptions[] = [];
  const disposed: boolean[] = [];
  const revealed: string[] = [];

  const createPathTree = vi.fn(async (_container: HTMLElement, options: PathTreeOptions): Promise<PathTreeHandle> => {
    calls.push(options);
    const index = disposed.push(false) - 1;
    return {
      focus: () => {},
      layout: () => {},
      async reveal(path: string) {
        revealed.push(path);
        /*
          A *directory*, and so only reported when a directory can be chosen.

          The real tree opens on a folder and reports it only if `select` allows one, which means a
          file picker arrives with nothing chosen and `Select` disabled. Announcing it regardless let
          a `select: "file"` caller's test pass with `Select` live for a directory the widget would
          never have offered. Raised by an independent review.
        */
        const node = { path, name: path.split(/[\\/]/).filter(Boolean).pop() ?? path, isDir: true };
        if (options.select !== "file") options.onSelect(node);
        // `true` = the path resolved. `false` is how the real one reports "no such folder on this
        // machine", which the picker turns into a message rather than opening somewhere else silently.
        return true;
      },
      async refresh() {},
      dispose() {
        disposed[index] = true;
      },
    };
  });

  return {
    createPathTree,
    /** The options the picker built the tree with -- `select`, `showDotfiles`, and the callbacks. */
    calls,
    /** Whether each tree built has been disposed, so a test can prove the picker cleans up. */
    disposed,
    /** The paths the picker asked to open on, in order. Replaces asserting on a `browseDir` call. */
    revealed,
    /**
     * Forget every tree built so far.
     *
     * The stub is created once per module (a `vi.mock` factory hoists above anything per-test), so
     * `calls` accumulates across a file. A test that wants to talk about "the tree this case opened"
     * needs a clean slate; call this from `beforeEach`.
     */
    reset() {
      calls.length = 0;
      disposed.length = 0;
      revealed.length = 0;
      createPathTree.mockClear();
    },
    /**
     * Drive the picker's choice, standing in for clicking a row.
     *
     * The real tree reports the focused element; a file is only ever chosen this way, which is why
     * `isDir` is a parameter -- `select: "file"` callers need a file and the directory pickers need a
     * folder, and the stub should not decide that for them.
     */
    choose(path: string, isDir = true) {
      const options = calls.at(-1);
      if (!options) throw new Error("no path tree has been created yet");
      // Refuses what the real widget refuses, rather than letting a test choose a row the product
      // renders inert. A test that trips this is asserting behaviour the picker does not have.
      const allowed = isDir ? options.select !== "file" : options.select !== "directory";
      if (!allowed) {
        throw new Error(`a ${isDir ? "directory" : "file"} cannot be chosen when select is "${options.select}"`);
      }
      options.onSelect({ path, name: path.split(/[\\/]/).filter(Boolean).pop() ?? path, isDir });
    },
  };
}
