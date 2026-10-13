import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { TreeInstance } from "@headless-tree/core";

export interface PathNode {
  path: string;
  name: string;
  isDir: boolean;
}

export const TREE_ROOT = "cadre:roots" as const;

export interface PathTreeSource {
  roots(signal: AbortSignal): Promise<PathNode[]>;
  children(path: string, signal: AbortSignal): Promise<{ entries: PathNode[]; truncated?: boolean }>;
}

export interface PathTreeOptions {
  source: PathTreeSource;
  select: "directory" | "file" | "both";
  separator: string;
  ariaLabel: string;
  onSelect(node: PathNode | undefined): void;
  onConfirm(node: PathNode): void;
  onError(path: string, message: string): void;
  onListed?(path: string): void;
  onTruncated(path: string): void;
}

export interface PathTreeHandle {
  focus(): void;
  reveal(path: string): Promise<boolean>;
  layout(): void;
  dispose(): void;
}

function selectable(node: PathNode, select: PathTreeOptions["select"]): boolean {
  return node.isDir ? select !== "file" : select !== "directory";
}

function pathKey(path: string, separator: string): string {
  const unified = (separator === "\\" ? path.replace(/[\\/]+/g, "/") : path.replace(/\/+/g, "/"))
    .replace(/\/+$/, "");
  return separator === "\\" ? unified.toLowerCase() : unified;
}

/** REUI's Headless Tree, kept behind the shared picker API for remote filesystem browsing. */
export async function createPathTree(container: HTMLElement, options: PathTreeOptions): Promise<PathTreeHandle> {
  const [{ createTree, asyncDataLoaderFeature, hotkeysCoreFeature }, { PathTreeView }] = await Promise.all([
    import("@headless-tree/core"), import("./pathTreeView.js"),
  ]);
  const root = createRoot(container);
  const inFlight = new Set<AbortController>();
  const failedListings = new Set<string>();
  let expandedPaths = new Set<string>();
  const nodes = new Map<string, PathNode>([[TREE_ROOT, { path: TREE_ROOT, name: "", isDir: true }]]);
  let disposed = false;
  let rendering = false;
  let selectedPath: string | undefined;
  let revealing: string | undefined;
  let revealQueue = Promise.resolve(false);

  function render() {
    if (disposed || rendering) return;
    rendering = true;
    queueMicrotask(() => {
      rendering = false;
      if (!disposed) root.render(createElement(PathTreeView, { tree, options, selectedPath }));
    });
  }

  async function listing(path: string): Promise<{ id: string; data: PathNode }[]> {
    if (disposed) return [];
    const attempt = new AbortController();
    inFlight.add(attempt);
    try {
      const answer = path === TREE_ROOT
        ? { entries: await options.source.roots(attempt.signal), truncated: false }
        : await options.source.children(path, attempt.signal);
      if (disposed) return [];
      failedListings.delete(path);
      options.onListed?.(path);
      if (answer.truncated) options.onTruncated(path);
      const entries = answer.entries.filter((node) => {
        if (options.select === "directory" && !node.isDir) return false;
        const key = pathKey(node.path, options.separator);
        // A hidden path named explicitly must remain reachable without exposing every dotfile.
        return !node.name.startsWith(".") || revealing === key || revealing?.startsWith(`${key}/`);
      }).sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
      for (const node of entries) nodes.set(node.path, node);
      return entries.map((data) => ({ id: data.path, data }));
    } catch (error) {
      if (!disposed && !(error instanceof Error && error.name === "AbortError")) {
        failedListings.add(path);
        options.onError(path, error instanceof Error ? error.message : String(error));
      }
      return [];
    } finally {
      inFlight.delete(attempt);
    }
  }

  const tree: TreeInstance<PathNode> = createTree<PathNode>({
    rootItemId: TREE_ROOT,
    getItemName: (item) => item.getItemData().name,
    isItemFolder: (item) => item.getItemData().isDir,
    dataLoader: {
      getItem: (id) => nodes.get(id)!,
      getChildrenWithData: listing,
    },
    setState: render,
    setExpandedItems: () => {
      const next = new Set(tree.getState().expandedItems);
      for (const id of next) {
        if (!disposed && !expandedPaths.has(id) && failedListings.delete(id)) {
          // A failed listing is retryable on the next expansion, including keyboard expansion.
          void tree.getItemInstance(id).invalidateChildrenIds();
        }
      }
      expandedPaths = next;
    },
    setFocusedItem: () => {
      const id = tree.getState().focusedItem;
      const node = id ? nodes.get(id) : undefined;
      if (!disposed) {
        const selected = node && selectable(node, options.select) ? node : undefined;
        selectedPath = selected?.path;
        options.onSelect(selected);
      }
      render();
    },
    scrollToItem: (item) => { if (!disposed) item.getElement()?.scrollIntoView?.({ block: "nearest" }); },
    hotkeys: {
      customConfirm: { hotkey: "Enter", preventDefault: true, handler: (_event, current) => {
        if (disposed) return;
        const item = current.getFocusedItem();
        const node = item?.getItemData();
        if (node && selectable(node, options.select)) options.onConfirm(node);
        else if (item?.isFolder()) { if (item.isExpanded()) item.collapse(); else item.expand(); }
      } },
    },
    features: [asyncDataLoaderFeature, hotkeysCoreFeature],
  });
  tree.setMounted(true);
  await tree.loadChildrenIds(TREE_ROOT);
  tree.rebuildTree();

  async function walk(path: string): Promise<boolean> {
    const target = pathKey(path, options.separator);
    revealing = target;
    try {
      let current = TREE_ROOT as string;
      let depth = -1;
      while (!disposed) {
        let children = await tree.loadChildrenIds(current);
        const nextSegment = () => children.map((id) => nodes.get(id)!).find((node) => {
          const candidate = pathKey(node.path, options.separator);
          return candidate === target || target.startsWith(`${candidate}/`);
        });
        let next = nextSegment();
        if (!next) {
          await tree.getItemInstance(current).invalidateChildrenIds();
          children = await tree.loadChildrenIds(current);
          next = nextSegment();
        }
        if (disposed || !next) return false;
        const key = pathKey(next.path, options.separator);
        // The daemon may return a symlink or a directory as its own child; never loop on it.
        if (key.length <= depth) return false;
        depth = key.length;
        const item = tree.getItemInstance(next.path);
        if (next.isDir) {
          await tree.loadChildrenIds(next.path);
          if (disposed) return false;
          if (!item.isExpanded()) item.expand();
        }
        if (key === target) {
          item.setFocused();
          return true;
        }
        if (!next.isDir) return false;
        current = next.path;
      }
      return false;
    } finally {
      revealing = undefined;
    }
  }

  return {
    focus() {
      if (disposed || !tree.getItems().length) return;
      // Commit the revealed row before returning keyboard focus to the tree.
      flushSync(() => root.render(createElement(PathTreeView, { tree, options, selectedPath })));
      const item = tree.getFocusedItem();
      item.getElement()?.focus();
      item.getElement()?.scrollIntoView?.({ block: "nearest" });
    },
    reveal(path) {
      // Serial walks keep each reveal's hidden-path filter and selection together.
      revealQueue = revealQueue.then(() => walk(path));
      return revealQueue;
    },
    layout() {},
    dispose() {
      disposed = true;
      for (const attempt of inFlight) attempt.abort();
      inFlight.clear();
      tree.registerElement(null);
      queueMicrotask(() => root.unmount());
      tree.setMounted(false);
    },
  };
}
