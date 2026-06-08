import type { MouseEvent } from "react";
import type { IDockviewPanelHeaderProps } from "dockview";
import { cn } from "../lib/utils.js";

export function DockTab(props: IDockviewPanelHeaderProps) {
  const dirty = Boolean((props.params as { dirty?: boolean }).dirty);
  const title = props.api.title ?? props.api.id;

  function close(e: MouseEvent) {
    e.stopPropagation();
    if (dirty && !window.confirm(`Discard unsaved changes to ${title}?`)) return;
    props.api.close();
  }

  return (
    <div className="flex items-center gap-1 px-2 text-xs">
      <span>{title}</span>
      <span className={cn("text-[10px]", dirty ? "text-primary" : "text-transparent")} aria-hidden>●</span>
      <button
        type="button"
        aria-label={`close ${title}`}
        className="ml-1 text-muted-foreground hover:text-foreground"
        onClick={close}
      >
        ×
      </button>
    </div>
  );
}
