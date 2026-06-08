import { cn } from "../lib/utils.js";

export interface OpenFile { path: string; dirty: boolean }

function basename(p: string): string { return p.split("/").pop() ?? p; }

export function FileTabs({
  open, activePath, onActivate, onClose,
}: { open: OpenFile[]; activePath?: string; onActivate: (path: string) => void; onClose: (path: string) => void }) {
  return (
    <div className="flex items-center gap-1 border-b border-border bg-card px-1">
      {open.map((f) => (
        <div
          key={f.path}
          className={cn("flex items-center gap-1 rounded-t px-2 py-1 text-xs cursor-pointer", f.path === activePath ? "bg-background text-foreground" : "text-muted-foreground hover:bg-accent")}
          onClick={() => onActivate(f.path)}
        >
          <span>{basename(f.path)}</span>
          <span className={cn("text-[10px]", f.dirty ? "text-primary" : "text-transparent")}>●</span>
          <button aria-label={`close ${f.path}`} className="ml-1 text-muted-foreground hover:text-foreground" onClick={(e) => { e.stopPropagation(); onClose(f.path); }}>×</button>
        </div>
      ))}
    </div>
  );
}
