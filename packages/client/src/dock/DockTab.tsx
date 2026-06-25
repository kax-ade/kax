import type { MouseEvent, HTMLAttributes, PointerEvent } from "react";
import type { IDockviewPanelHeaderProps } from "dockview";
import { Circle, X } from "lucide-react";
import { cn } from "../lib/utils.js";

// dockview passes the tab its pointer/DOM handlers (onPointerDown/Up/Leave, etc.)
// as props and expects the tab to forward them onto its root element - that's how it
// detects the pointer-down that starts a tab drag. We must spread `...rest`, exactly
// like dockview's own DockviewDefaultTab, or drag-between-panes stops working.
type DockTabProps = IDockviewPanelHeaderProps & HTMLAttributes<HTMLDivElement>;

export function DockTab(props: DockTabProps) {
  const { api, containerApi: _containerApi, params, ...rest } = props;
  const dirty = Boolean((params as { dirty?: boolean }).dirty);
  const title = api.title ?? api.id;
  // File tabs show a disambiguated basename; reveal the full absolute path on hover.
  const fullPath = (params as { path?: string }).path;

  function close(e: MouseEvent) {
    e.stopPropagation();
    if (dirty && !window.confirm(`Discard unsaved changes to ${title}?`)) return;
    api.close();
  }

  return (
    <div {...rest} className="flex items-center gap-1 px-2 text-xs" title={fullPath ?? title}>
      <span>{title}</span>
      <Circle className={cn("h-2 w-2", dirty ? "fill-current text-primary" : "text-transparent")} aria-hidden />
      <button
        type="button"
        aria-label={`close ${title}`}
        className="ml-1 text-muted-foreground hover:text-foreground"
        onClick={close}
        // Don't let a press on the close button begin a tab drag.
        onPointerDown={(e: PointerEvent) => e.stopPropagation()}
      >
        <X className="h-3 w-3" aria-hidden />
      </button>
    </div>
  );
}
