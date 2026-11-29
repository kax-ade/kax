import { useState } from "react";
import { Check, ChevronRight, ChevronUp, Folder, FolderOpen, Plus } from "lucide-react";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { COMPOSER_PILL, COMPOSER_PILL_ICON } from "../composer-chrome.js";
import { normalizePath } from "../machine-overview.js";
import type { SpawnPathOption } from "../session-list.js";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.js";
import { selectTriggerVariants } from "../ui/select.js";

export interface DraftFolderGroup {
  key: string;
  name: string;
  folders: readonly SpawnPathOption[];
}

export function DraftFolderPicker({ groups, selectedProject, folder, disabled, online, onPick, onAdd }: {
  groups: readonly DraftFolderGroup[];
  selectedProject: string | undefined;
  folder: SpawnPathOption | undefined;
  disabled: boolean;
  online: boolean;
  onPick: (projectKey: string, path: string) => void;
  onAdd: () => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [browsed, setBrowsed] = useState<string>();
  const project = groups.find((group) => group.key === browsed)
    ?? groups.find((group) => group.key === selectedProject) ?? groups[0];

  return (
    <Popover open={open} onOpenChange={(next) => { setOpen(next); setBrowsed(undefined); }}>
      <PopoverTrigger aria-label={t("spawn.draft.folderAria")} disabled={disabled}
        className={cn(selectTriggerVariants(), COMPOSER_PILL, "max-w-52")} title={folder?.path}>
        <FolderOpen className={COMPOSER_PILL_ICON} aria-hidden />
        <span className="truncate">{folder?.path ?? t("spawn.draft.folderPlaceholder")}</span>
        <ChevronUp className="size-4 shrink-0 opacity-50" aria-hidden />
      </PopoverTrigger>
      <PopoverContent side="top" align="start" sideOffset={8}
        aria-label={t("spawn.draft.folderAria")} className="w-[420px] max-w-[calc(100vw-16px)] p-1.5">
        {groups.length > 0 ? (
          <div className="grid min-w-0 grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
            <nav aria-label={t("workspace.page.projectsTitle")} className="scrollbar-monaco flex max-h-64 min-w-0 flex-col gap-0.5 overflow-y-auto border-r pr-1.5">
              {groups.map((group) => (
                <button key={group.key} type="button" aria-current={group.key === project?.key ? "true" : undefined}
                  className={cn("flex min-w-0 items-center gap-1.5 rounded-sm px-2 py-1.5 text-left text-xs hover:bg-accent",
                    group.key === project?.key && "bg-accent text-accent-foreground")}
                  title={group.name} onClick={() => setBrowsed(group.key)}>
                  <Folder className="size-3.5 shrink-0" aria-hidden />
                  <span className="flex-1 truncate">{group.name}</span>
                  <ChevronRight className="size-3 shrink-0 opacity-50" aria-hidden />
                </button>
              ))}
            </nav>
            <div role="group" aria-label={t("spawn.draft.folderAria")}
              className="scrollbar-monaco flex max-h-64 min-w-0 flex-col gap-0.5 overflow-y-auto pl-1.5">
              {project?.folders.map((option) => {
                const selected = project.key === selectedProject && folder !== undefined
                  && normalizePath(folder.path) === normalizePath(option.path);
                return (
                  <button key={option.path} type="button" aria-pressed={selected} disabled={!online}
                    className="flex min-w-0 items-start gap-1.5 rounded-sm px-2 py-1.5 text-left font-mono text-xs hover:bg-accent disabled:opacity-50"
                    onClick={() => { onPick(project.key, option.path); setOpen(false); }}>
                    {selected ? <Check className="size-3.5 shrink-0" aria-hidden /> : <FolderOpen className="size-3.5 shrink-0 opacity-60" aria-hidden />}
                    <span className="min-w-0 break-all">{option.path}</span>
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}
        <button type="button" className="mt-1 flex w-full items-center gap-1.5 rounded-sm px-2 py-1.5 text-left text-xs hover:bg-accent"
          onClick={() => { setOpen(false); onAdd(); }}>
          <Plus className="size-3.5" aria-hidden />{t("spawn.draft.addFolder")}
        </button>
      </PopoverContent>
    </Popover>
  );
}
