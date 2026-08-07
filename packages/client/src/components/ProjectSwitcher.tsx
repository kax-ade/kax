import { Check, ChevronsUpDown } from "lucide-react";
import { useSessionState } from "../react/context.js";
import { cn } from "../lib/utils.js";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./ui/dropdown-menu.js";
import { useChatListModel } from "./use-chat-list.js";
import type { ProjectEntry } from "./session-list.js";

/**
 * The window's scope selector: one project at a time.
 *
 * It is also the only place a path is shown. A session row that repeats the checkout path for every
 * one of its rows says the same thing twenty-five times and buries the thing that differs, so the
 * path lives here, in the title, and the rows below carry names.
 */
export function ProjectSwitcher() {
  const { entries, active } = useChatListModel();
  const setActiveProjectKey = useSessionState((s) => s.setActiveProjectKey);

  return (
    <div className="border-b border-border p-2">
      <DropdownMenu>
        <DropdownMenuTrigger
          aria-label="active project"
          disabled={entries.length === 0}
          className="flex w-full min-w-0 items-center gap-2 rounded-md border border-border bg-background px-2 py-1.5 text-left hover:bg-accent disabled:opacity-60"
        >
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium">{active?.name ?? "No project"}</span>
            <span className="block truncate text-[10px] text-muted-foreground" title={active?.path}>
              {active?.path ?? "Nothing running yet"}
            </span>
          </span>
          <ChevronsUpDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="max-h-80 w-72 overflow-y-auto">
          {entries.map((entry) => (
            <DropdownMenuItem
              key={entry.key}
              aria-label={`select project ${entry.name}`}
              className="items-start gap-2"
              onSelect={() => setActiveProjectKey(entry.key)}
            >
              <Check className={cn("mt-0.5 h-3.5 w-3.5 shrink-0", entry.key !== active?.key && "opacity-0")} aria-hidden />
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5">
                  <span className="min-w-0 truncate text-sm">{entry.name}</span>
                  <UnregisteredBadge entry={entry} />
                  <span className="ml-auto shrink-0 text-[10px] text-muted-foreground">{entry.sessionCount}</span>
                </span>
                {entry.path ? (
                  <span className="block truncate text-[10px] text-muted-foreground" title={entry.path}>{entry.path}</span>
                ) : null}
              </span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/**
 * Marks the directories that were inferred from session cwds. Without the mark they read as
 * projects the user set up, and "why is this here and why can I not configure it" is the next
 * question.
 */
function UnregisteredBadge({ entry }: { entry: ProjectEntry }) {
  if (entry.kind === "registered") return null;
  return (
    <span className="shrink-0 rounded border border-dashed border-border px-1 text-[9px] uppercase tracking-wide text-muted-foreground">
      {entry.kind === "none" ? "no path" : "unregistered"}
    </span>
  );
}
