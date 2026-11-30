import type { ComponentType } from "react";
import type { FsEntry } from "@cadre/protocol";

export type BundledFileManager = ComponentType<{
  provider: {
    list(path: string, signal?: AbortSignal): Promise<{ path: string; parent: string | null; entries: FsEntry[]; truncated?: boolean }>;
  };
  initialPath: string;
  mode: "browse" | "file" | "directory" | "both";
  title: string;
  places?: readonly FsEntry[];
  rootPath?: string;
  onCancel?: () => void;
  onSelect?: (entry: FsEntry) => void;
  onOpen?: (entry: FsEntry) => void;
}>;
