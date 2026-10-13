import type { TreeInstance } from "@headless-tree/core";
import { File, Folder, FolderOpen } from "lucide-react";
import { Tree, TreeItem, TreeItemLabel } from "./ui/tree.js";
import type { PathNode, PathTreeOptions } from "./pathTree.js";

export function PathTreeView({ tree, options, selectedPath }: {
  tree: TreeInstance<PathNode>;
  options: PathTreeOptions;
  selectedPath?: string;
}) {
  return <Tree tree={tree} aria-label={options.ariaLabel}>
    {tree.getItems().map((item) => {
      const node = item.getItemData();
      const Icon = node.isDir ? item.isExpanded() ? FolderOpen : Folder : File;
      return <TreeItem key={item.getId()} item={item} title={node.path}
        aria-selected={selectedPath === node.path} data-selected={selectedPath === node.path}
        onClick={(event) => {
          item.setFocused();
          if (event.target instanceof Element && event.target.closest("[data-tree-toggle]")) {
            if (item.isExpanded()) item.collapse(); else item.expand();
          }
        }}
        onDoubleClick={() => {
          const allowed = node.isDir ? options.select !== "file" : options.select !== "directory";
          if (allowed) options.onConfirm(node);
          else if (item.isFolder()) { if (item.isExpanded()) item.collapse(); else item.expand(); }
        }}>
        <TreeItemLabel item={item}>
          <Icon aria-hidden="true" className="pointer-events-none size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.5} />
          <span className="cadre-path-label min-w-0 truncate">{node.name}</span>
        </TreeItemLabel>
      </TreeItem>;
    })}
  </Tree>;
}
