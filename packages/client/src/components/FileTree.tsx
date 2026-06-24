import { useEffect, useState } from "react";
import type { FileEntryStatus } from "@cadre/protocol";
import type { DirEntry, FileSystem } from "../fs/types.js";
import { cn } from "../lib/utils.js";

const STATUS_LABELS: Record<FileEntryStatus, string> = {
  modified: "M",
  added: "A",
  untracked: "?",
  deleted: "D",
  renamed: "R",
  conflicted: "U",
  clean: "",
};

const STATUS_CLASSES: Record<FileEntryStatus, string> = {
  modified: "text-amber-600",
  added: "text-emerald-600",
  untracked: "text-muted-foreground",
  deleted: "text-destructive",
  renamed: "text-emerald-600",
  conflicted: "text-destructive",
  clean: "",
};

// A missing directory is an expected state (e.g. a worktree that was merged
// and removed), not a real error. Match the OS "not found" codes/messages
// across platforms: ENOENT is `os error 2` (POSIX) / `os error 3` (Windows).
function isPathNotFound(message: string): boolean {
  return (
    /\bos error [23]\b/.test(message) ||
    /cannot find the (?:path|file)/i.test(message) ||
    /no such file or directory/i.test(message)
  );
}

function StatusBadge({ status, name }: { status?: FileEntryStatus; name: string }) {
  if (!status || status === "clean") return null;
  const label = STATUS_LABELS[status];
  if (!label) return null;
  return (
    <span aria-label={`${status} ${name}`} className={cn("ml-1 text-[10px] font-mono", STATUS_CLASSES[status])}>
      {label}
    </span>
  );
}

function Node({
  fs,
  entry,
  depth,
  onOpenFile,
  fileStatuses,
}: {
  fs: FileSystem;
  entry: DirEntry;
  depth: number;
  onOpenFile: (path: string) => void;
  fileStatuses?: Map<string, FileEntryStatus>;
}) {
  const [open, setOpen] = useState(false);
  const [children, setChildren] = useState<DirEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function toggle() {
    if (!entry.isDir) {
      onOpenFile(entry.path);
      return;
    }
    const next = !open;
    setOpen(next);
    if (next && children === null) {
      try {
        setChildren(await fs.readDir(entry.path));
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    }
  }

  return (
    <div>
      <div
        className="flex cursor-pointer items-center gap-1 rounded px-1 text-sm hover:bg-accent"
        style={{ paddingLeft: `${depth * 12 + 4}px` }}
        onClick={toggle}
      >
        <span className="text-muted-foreground">{entry.isDir ? (open ? "v" : ">") : "-"}</span>
        <span className={cn(entry.isDir && "font-medium")}>{entry.name}</span>
        <StatusBadge status={fileStatuses?.get(entry.path)} name={entry.name} />
      </div>
      {error ? (
        <div
          className={cn("px-2 text-xs", isPathNotFound(error) ? "text-muted-foreground" : "text-destructive")}
          style={{ paddingLeft: `${depth * 12 + 16}px` }}
        >
          {isPathNotFound(error) ? "Folder no longer exists" : error}
        </div>
      ) : null}
      {open && children?.map((c) => (
        <Node key={c.path} fs={fs} entry={c} depth={depth + 1} onOpenFile={onOpenFile} fileStatuses={fileStatuses} />
      ))}
    </div>
  );
}

export function FileTree({
  fs,
  root,
  onOpenFile,
  fileStatuses,
}: {
  fs: FileSystem;
  root: string;
  onOpenFile: (path: string) => void;
  fileStatuses?: Map<string, FileEntryStatus>;
}) {
  const [entries, setEntries] = useState<DirEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setEntries(null);
    setError(null);
    fs.readDir(root)
      .then((e) => alive && setEntries(e))
      .catch((e) => alive && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      alive = false;
    };
  }, [fs, root]);

  if (error) {
    return isPathNotFound(error) ? (
      <div className="p-3 text-xs text-muted-foreground">
        Working directory no longer exists - it may have been a worktree that was merged or removed.
      </div>
    ) : (
      <div className="p-2 text-xs text-destructive">{error}</div>
    );
  }
  if (!entries) return <div className="p-2 text-xs text-muted-foreground">Loading...</div>;
  return (
    <div className="py-1">
      {entries.map((e) => (
        <Node key={e.path} fs={fs} entry={e} depth={0} onOpenFile={onOpenFile} fileStatuses={fileStatuses} />
      ))}
    </div>
  );
}
