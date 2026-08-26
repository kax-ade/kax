/**
 * **VS Code's own tree widget, driven by the daemon's filesystem, outside the workbench.**
 *
 * The client already ships `@codingame/monaco-vscode-api` and runs a real VS Code workbench
 * (`src/workbench/`), so `AsyncDataTree` is a dependency that is already paid for -- virtualization,
 * twisties, indent guides and keyboard navigation included. Reaching into `vscode/vs/base/...` is
 * the same deep-import route `fsProvider.ts` already takes; `base/` is VS Code's dependency-free UI
 * layer, which is why this needs no services and works with the workbench uninitialised.
 *
 * Two consequences of that choice are load-bearing, and both are why this file exists at all rather
 * than the widget being constructed inside the React component:
 *
 * - **The import must be dynamic.** These modules pull in `media/*.css`, which only Vite's
 *   `?inline` plugin can load (`vite.config.ts`, `vscodeCssAsString`). A static import at the top of
 *   a component would drag that into every bundle that touches the component.
 * - **The widget is imperative and jsdom cannot render it.** `AsyncDataTree` sits on VS Code's
 *   virtualized `ListView`, which asks layout for a viewport height; jsdom answers 0 and renders
 *   *zero rows* -- measured, not assumed. So the tree's own behaviour is covered in Playwright, and
 *   keeping it behind this seam is what lets a jsdom test mock the module wholesale.
 */

/** One filesystem entry, as the picker thinks of it. The tree's element type. */
export interface PathNode {
  path: string;
  name: string;
  isDir: boolean;
}

/**
 * The tree's input: a synthetic parent whose children are the machine's roots.
 *
 * Deliberately not a path shape, and deliberately printable. It began as `" roots"` -- a leading
 * space -- which is both invisible in a diff and, as it turned out, silently corruptible: one
 * mangled write turned it into a NUL byte and made the whole module non-text. A sentinel that is
 * valid on no filesystem and legible in a review is worth more than a clever one.
 */
export const TREE_ROOT = "cadre:roots" as const;
export type TreeInput = typeof TREE_ROOT;

export interface PathTreeSource {
  /** The machine's roots, listed once, as the input's children. */
  roots(signal: AbortSignal): Promise<PathNode[]>;
  /**
   * One directory's entries. Rejecting is expected and is reported per directory.
   *
   * `truncated` is the daemon's own flag for "there were more than I was willing to send". It is
   * carried rather than dropped because it is the one state the user cannot infer: an empty folder
   * and a folder whose remaining entries were withheld look identical in a tree.
   */
  children(path: string, signal: AbortSignal): Promise<{ entries: PathNode[]; truncated?: boolean }>;
}

export interface PathTreeOptions {
  source: PathTreeSource;
  /**
   * Which entries may be selected -- and, for `"directory"`, which are listed at all.
   *
   * A directory picker **hides files outright** rather than rendering them inert. Every path it can
   * return is a folder, so a file on screen is a row that exists only to be refused: it pads the
   * list, it swallows a click, and in a folder of a hundred files it buries the handful of
   * subdirectories that are the actual choices. `"file"` and `"both"` still show directories, inert
   * where they cannot be chosen, because there a folder is the way *to* the answer.
   */
  select: "directory" | "file" | "both";
  /** The machine's path separator, used to compare paths the way that filesystem does. */
  separator: string;
  /** The widget's accessible name. Passed in because this module has no `t`. */
  ariaLabel: string;
  onSelect(node: PathNode | undefined): void;
  /** Double-click / Enter: choose and confirm in one gesture. */
  onConfirm(node: PathNode): void;
  /** A directory that would not list, reported as it happens rather than collected at the end. */
  onError(path: string, message: string): void;
  /** A directory the daemon did not list in full. */
  onTruncated(path: string): void;
}

export interface PathTreeHandle {
  /** Put keyboard focus in the tree, so arrow keys work without a click first. */
  focus(): void;
  /**
   * Expand every ancestor of `path`, then focus and select it.
   *
   * Resolves `false` when the path does not exist on the machine. The caller has to say so: the flat
   * picker asked for `initialPath` directly and surfaced the daemon's `ENOENT`, whereas a tree walk
   * that simply runs out of matching children would otherwise open on the last real ancestor and
   * report nothing at all.
   */
  reveal(path: string): Promise<boolean>;
  layout(): void;
  dispose(): void;
}

const ROW_HEIGHT = 22;

function selectable(node: PathNode, select: PathTreeOptions["select"]): boolean {
  return node.isDir ? select !== "file" : select !== "directory";
}

/**
 * The form of a path used only for *comparison* while revealing.
 *
 * Two things it has to get right, both raised by an independent review:
 *
 * - **Separators are unified throughout, not just at the boundary.** A caller may hold
 *   `C:/Users/me` while the machine spells its own entries `C:\Users\me` -- a path pasted from a
 *   terminal, or one this app normalized elsewhere. Comparing raw meant the walk cleared the drive
 *   root and then failed at the very next level.
 * - **Case is folded only where the filesystem folds it.** Keyed on the machine's own `separator`,
 *   because that is the one fact available here that distinguishes the two families. Lowercasing
 *   unconditionally is not a harmless widening on POSIX: `/repo` and `/Repo` are different
 *   directories, and `find` would take whichever came first and hand the *wrong* path to `onSelect`.
 */
function pathKey(path: string, separator: string): string {
  const unified = path.replace(/[\\/]+/g, "/").replace(/\/+$/, "");
  return separator === "\\" ? unified.toLowerCase() : unified;
}

/**
 * Build the tree into `container`.
 *
 * Async because the module import is. The caller owns disposal, and must call it: the widget
 * registers window listeners that outlive the React tree otherwise.
 */
export async function createPathTree(
  container: HTMLElement,
  options: PathTreeOptions,
): Promise<PathTreeHandle> {
  const [{ AsyncDataTree }, { unthemedListStyles }] = await Promise.all([
    import("@codingame/monaco-vscode-api/vscode/vs/base/browser/ui/tree/asyncDataTree"),
    import("@codingame/monaco-vscode-api/vscode/vs/base/browser/ui/list/listWidget"),
  ]);

  /*
    Every listing this tree has in flight, so unmounting stops them.

    A directory listing is real work on the other machine, and a user clicking through a tree
    abandons most of what they ask for -- the same reason the flat picker cancelled its browse. The
    tree has no single "current" request, so they are held as a set and aborted together.
  */
  const inFlight = new Set<AbortController>();

  /**
   * The path a `reveal` is currently walking towards, if any.
   *
   * The dotfile filter and the reveal read the *same* listing, so hiding `.config` also hid it from
   * the walk -- and a path typed into the field came back as "no such folder on this machine" for a
   * folder that plainly exists. A path you have named is not a browse: the filter's job is to keep
   * out what you did not ask for, and this is asked for by name. So an entry on the way to the
   * target survives the filter, and nothing else about it changes.
   */
  let revealing: string | undefined;

  /** Whether `candidate` is the reveal target or one of its ancestors. */
  function onTheWay(candidate: string): boolean {
    if (revealing === undefined) return false;
    const key = pathKey(candidate, options.separator);
    return revealing === key || revealing.startsWith(`${key}/`);
  }

  async function listing(
    load: (signal: AbortSignal) => Promise<{ entries: PathNode[]; truncated?: boolean }>,
    path: string,
  ): Promise<PathNode[]> {
    const attempt = new AbortController();
    inFlight.add(attempt);
    try {
      const answer = await load(attempt.signal);
      if (answer.truncated) options.onTruncated(path);
      // Files are dropped here rather than at render, so they are absent from focus, type-ahead and
      // the row count as well as from the screen -- an inert row is still a row the keyboard has to
      // step over.
      const visible = options.select === "directory" ? answer.entries.filter((e) => e.isDir) : answer.entries;
      /*
        Dotted entries are hidden, with no switch to unhide them.

        There was one -- a `dotfiles` checkbox in the header -- and what it bought, once a directory
        picker stopped listing files at all, was the ability to *browse* to a dot-directory. That is
        a rare enough errand to be worth one line of typing rather than a permanent control on a
        dialog whose other three widgets are the answer, the tree, and Cancel. `onTheWay` is what
        makes the trade honest: a path you name reaches `~/.config/nvim` whether or not anything
        would have listed it, so hiding costs discoverability and never reachability.
      */
      return visible.filter((e) => !e.name.startsWith(".") || onTheWay(e.path));
    } catch (err) {
      // An abort is not a failure to report: the picker is closing, or the user asked for something
      // else. Anything else is this directory's own problem and is named as such.
      if (!(err instanceof Error && err.name === "AbortError")) {
        options.onError(path, err instanceof Error ? err.message : String(err));
      }
      /*
        Resolved empty rather than rethrown. `AsyncDataTree` has no documented behaviour for a
        rejecting `getChildren` -- verified by reading the shipped types, which say only
        `Promise<Iterable<T>>` -- and an unhandled rejection inside the widget would take the whole
        tree down for one unreadable folder. An empty directory beside a message naming it is the
        degradation that keeps the rest of the tree usable.
      */
      return [];
    } finally {
      inFlight.delete(attempt);
    }
  }

  const tree = new (AsyncDataTree as unknown as new (...args: unknown[]) => Record<string, (...a: never[]) => unknown>)(
    "cadre-path-picker",
    container,
    { getHeight: () => ROW_HEIGHT, getTemplateId: () => "path" },
    [
      {
        templateId: "path",
        renderTemplate(parent: HTMLElement) {
          const row = document.createElement("span");
          row.className = "cadre-path-row";
          const icon = document.createElement("span");
          icon.className = "cadre-path-icon";
          const label = document.createElement("span");
          label.className = "cadre-path-label";
          row.append(icon, label);
          parent.appendChild(row);
          return { row, icon, label };
        },
        renderElement(
          node: { element: PathNode },
          _index: number,
          tpl: { row: HTMLElement; icon: HTMLElement; label: HTMLElement },
        ) {
          const entry = node.element;
          tpl.label.textContent = entry.name;
          tpl.icon.textContent = entry.isDir ? "\u{1F4C1}" : "\u{1F4C4}";
          // Reached only in `file`/`both` mode now -- a directory picker filters files out of the
          // listing entirely -- so this marks the folders a file picker can open but not return.
          tpl.row.classList.toggle("cadre-path-row--inert", !selectable(entry, options.select));
        },
        disposeTemplate() {
          /* the elements go with the row */
        },
      },
    ],
    {
      hasChildren: (element: TreeInput | PathNode) => element === TREE_ROOT || element.isDir,
      getChildren: (element: TreeInput | PathNode) =>
        element === TREE_ROOT
          ? listing(async (signal) => ({ entries: await options.source.roots(signal) }), TREE_ROOT)
          : listing((signal) => options.source.children(element.path, signal), element.path),
    },
    {
      // Identity by path, so a refresh keeps expansion and selection where they were rather than
      // collapsing the tree under the user.
      identityProvider: { getId: (element: PathNode) => ({ toString: () => element.path }) },
      accessibilityProvider: {
        getWidgetAriaLabel: () => options.ariaLabel,
        getAriaLabel: (element: PathNode) => element.name,
      },
      // A file in directory mode is skipped by type-ahead and by keyboard selection rather than
      // being focusable and refusing to be chosen.
      filter: { filter: () => 1 },
    },
  ) as unknown as {
    setInput(input: TreeInput): Promise<void>;
    expand(element: PathNode): Promise<boolean>;
    setSelection(elements: PathNode[]): void;
    setFocus(elements: PathNode[]): void;
    reveal(element: PathNode): void;
    updateChildren(element?: TreeInput | PathNode, recursive?: boolean): Promise<void>;
    getNode(element?: TreeInput | PathNode): { children: { element: PathNode }[] };
    domFocus(): void;
    style(styles: Record<string, string | undefined>): void;
    onDidChangeFocus(cb: (e: { elements: PathNode[] }) => void): unknown;
    onMouseDblClick(cb: (e: { element: PathNode | null }) => void): unknown;
    onKeyDown(cb: (e: KeyboardEvent) => void): unknown;
    getFocus(): PathNode[];
    layout(height: number, width: number): void;
    dispose(): void;
  };

  /*
    **The candidate follows *focus*, not selection.**

    In a VS Code list, arrow keys move focus and leave selection alone -- selection changes on click
    or Enter. Reading selection therefore made the keyboard dead: the tree was focused, `ArrowDown`
    moved the highlight, and the footer never changed. Focus is the row the user is *on* by either
    input, which is exactly what `Select` should act on.

    An unselectable row -- a file while a directory is being chosen -- is skipped rather than
    clearing what was already picked. Clearing was the first behaviour and it is hostile: one stray
    click on a file threw away the folder the user had chosen, and neither the click nor the loss was
    something they asked for.
  */
  tree.onDidChangeFocus((event) => {
    const first = event.elements[0];
    if (first && selectable(first, options.select)) options.onSelect(first);
  });
  /*
    "The user means *this* one", by the two gestures that say so.

    There is no `onDidOpen` on `AsyncDataTree` -- checked against the shipped types after assuming
    otherwise and watching it throw. Double-click and Enter are separate events, so both are bound:
    the mouse one carries its element, and the keyboard one has to read the selection, because a
    keypress says nothing about which row it was aimed at.
  */
  /*
    **Colours are applied here, not in CSS, because the widget does not read CSS for them.**

    `list.css` lays a row out; what fills it is generated at runtime by the list's style controller
    from an `IListStyles` object, which the workbench's theme service normally supplies. Outside the
    workbench nobody calls it, so every row is `background: rgba(0,0,0,0)` -- measured, with
    `.monaco-list-row.selected.focused` present and correct on the element and 167 stylesheets
    adopted. Defining `--vscode-list-*` custom properties does nothing at all: no rule references
    them.

    The values are `var(...)` references rather than resolved colours, so the tree follows this app's
    own light/dark switch for free -- the generated rule carries the variable, and the cascade
    resolves it per theme. `unthemedListStyles` is the base so every field is populated and a future
    field added upstream cannot arrive as `undefined`.
  */
  tree.style({
    ...(unthemedListStyles as unknown as Record<string, string | undefined>),
    listBackground: "transparent",
    listHoverBackground: "var(--accent)",
    listHoverForeground: "var(--foreground)",
    listFocusBackground: "var(--accent)",
    listFocusForeground: "var(--foreground)",
    listActiveSelectionBackground: "var(--primary)",
    listActiveSelectionForeground: "var(--primary-foreground)",
    listFocusAndSelectionBackground: "var(--primary)",
    listFocusAndSelectionForeground: "var(--primary-foreground)",
    // Softer than the focused selection, but still unmistakable: once focus moves to `Select`, the
    // row that button will act on is the only thing telling the user what they are about to do.
    listInactiveSelectionBackground: "color-mix(in srgb, var(--primary) 34%, transparent)",
    listInactiveSelectionForeground: "var(--foreground)",
    listFocusOutline: "var(--ring)",
    listFocusAndSelectionOutline: "var(--ring)",
    treeIndentGuidesStroke: "var(--border)",
    treeInactiveIndentGuidesStroke: "var(--border)",
  });

  tree.onMouseDblClick((event) => {
    const element = event.element;
    if (element && selectable(element, options.select)) options.onConfirm(element);
  });
  tree.onKeyDown((event) => {
    if (event.key !== "Enter") return;
    const first = tree.getFocus()[0];
    if (first && selectable(first, options.select)) options.onConfirm(first);
  });

  function layout() {
    tree.layout(container.clientHeight, container.clientWidth);
  }

  layout();
  await tree.setInput(TREE_ROOT);

  return {
    focus() {
      tree.domFocus();
    },
    async reveal(path: string): Promise<boolean> {
      /*
        Walk down from the roots, expanding each ancestor in turn.

        There is no "expand to this path" on the widget -- it knows elements, not strings, and it
        only has the elements it has already loaded. So each level is expanded to *produce* the next
        level's elements, which is also what makes this the point where a bad `initialPath` stops:
        the first level that does not contain the next segment ends the walk, leaving the tree open
        as far as the path was real.
      */
      const target = pathKey(path, options.separator);
      // Set for the whole walk and cleared in `finally`, because every `expand` below re-enters
      // `listing` and each level has to be able to hold a hidden segment.
      revealing = target;
      try {
        return await walk(target);
      } finally {
        revealing = undefined;
      }
    },
    layout,
    dispose() {
      for (const attempt of inFlight) attempt.abort();
      inFlight.clear();
      tree.dispose();
    },
  };

  /** The walk itself, split out only so `reveal` can bracket it with `revealing`. */
  async function walk(target: string): Promise<boolean> {
    let current: TreeInput | PathNode = TREE_ROOT;
    /*
      A progress guard, not decoration. Every iteration must descend, and the only evidence of that
      available here is the key getting longer. A daemon that answered a directory with itself --
      or with a symlink loop presented as a child -- would otherwise spin this loop forever inside
      a dialog with no way out.
    */
    // `-1`, not `""`. A POSIX root's key *is* the empty string -- `pathKey("/", "/")` strips the
    // only separator it has -- so seeding this with a string made the guard reject the root itself
    // and every reveal on a POSIX machine failed at the first step.
    let depth = -1;
    for (;;) {
      // Annotated, not inferred: `current` is reassigned from `next` at the foot of the loop, and
      // inference then chases its own tail through `getNode`.
      const segment = (): PathNode | undefined => {
        const children: PathNode[] = tree.getNode(current).children.map((child) => child.element);
        return children.find((child) => {
          const candidate = pathKey(child.path, options.separator);
          // The boundary matters: `/foo` must not match a sibling called `/foobar`.
          return target === candidate || target.startsWith(`${candidate}/`);
        });
      };
      let next: PathNode | undefined = segment();
      if (!next) {
        /*
          Re-read this level once before concluding the path is not there.

          The walk reads the listing the tree already has, which may predate the question: a hidden
          folder was filtered out before this reveal named it -- `onTheWay` only reaches listings
          made *during* the walk -- and a folder created since the last listing is in the same
          position. One re-read per level is cheap against reporting "no such folder" for a folder
          that exists.
        */
        await tree.updateChildren(current, false);
        next = segment();
      }
      if (!next) return false;
      const key = pathKey(next.path, options.separator);
      if (key.length <= depth) return false;
      depth = key.length;
      const reached = key === target;
      if (reached) {
        // Opened *and* selected. The flat picker showed the contents of the folder it opened on,
        // and a tree that revealed a collapsed row would be offering less: the whole point of
        // opening here is to choose something at or under it.
        if (next.isDir) await tree.expand(next);
        tree.setSelection([next]);
        tree.setFocus([next]);
        tree.reveal(next);
        if (selectable(next, options.select)) options.onSelect(next);
        return true;
      }
      await tree.expand(next);
      current = next;
    }
  }
}
