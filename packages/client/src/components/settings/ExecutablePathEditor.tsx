import { FolderOpen } from "lucide-react";
import { Button } from "../ui/button.js";
import { Input } from "../ui/input.js";
import { Tooltip } from "../ui/tooltip.js";

export function ExecutablePathEditor({ version, path, disabled, pathLabel, placeholder, browseLabel, browseTitle, onChange, onCommit, onBrowse }: {
  version: string | undefined;
  path: string;
  disabled: boolean;
  pathLabel: string;
  placeholder: string;
  browseLabel: string;
  browseTitle: string;
  onChange: (path: string) => void;
  onCommit: () => void;
  onBrowse: () => void;
}) {
  return (
    <form className="flex h-8 min-w-0 items-center gap-2" onSubmit={(event) => {
      event.preventDefault();
      if (!disabled && path.trim()) onCommit();
    }}>
      <span className="shrink-0 font-mono text-xs text-muted-foreground" data-testid="executable-path-version">{version ? `v${version}` : "—"}</span>
      <span className="text-xs text-muted-foreground" aria-hidden>·</span>
      <Input
        aria-label={pathLabel}
        placeholder={placeholder}
        value={path}
        disabled={disabled}
        className="h-7 min-w-0 flex-1 rounded-sm border border-input bg-background px-2 py-0 font-mono text-xs text-foreground hover:border-muted-foreground focus-visible:border-ring"
        onChange={(event) => onChange(event.target.value)}
      />
      <Tooltip label={browseTitle}><Button type="button" variant="ghost" size="icon" className="h-7 w-7 shrink-0 rounded-sm"
        aria-label={browseLabel} disabled={disabled} onClick={onBrowse}>
        <FolderOpen aria-hidden />
      </Button></Tooltip>
    </form>
  );
}
