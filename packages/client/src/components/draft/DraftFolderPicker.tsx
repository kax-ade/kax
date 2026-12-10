import { useRef, type ReactNode } from "react";
import { Check, Folder, FolderKanban, FolderOpen, Plus, X } from "lucide-react";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { COMPOSER_PILL, COMPOSER_PILL_ICON } from "../composer-chrome.js";
import { normalizePath } from "../machine-overview.js";
import type { SpawnPathOption } from "../session-list.js";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.js";
import { selectTriggerVariants } from "../ui/select.js";
import { Tooltip } from "../ui/tooltip.js";
import { FOCUS_RING } from "../ui/focus.js";

export interface DraftFolderGroup {
  key: string;
  name: string;
  folders: readonly SpawnPathOption[];
  canAddFolder: boolean;
}

export type DraftLocationMenu = "project" | "folder";

const ROW = "flex w-full min-w-0 items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs hover:bg-accent focus-visible:bg-accent disabled:opacity-50";

function LocationMenu({ kind, tooltip, clearLabel, onClear, heading, value, icon, open, onOpenChange, disabled, className, children }: {
  kind: DraftLocationMenu;
  tooltip: string;
  clearLabel: string;
  onClear: () => void;
  heading: string;
  value: string | undefined;
  icon: typeof Folder;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  disabled: boolean;
  className: string;
  children: ReactNode;
}) {
  const Icon = icon;
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <Popover open={open && !disabled} onOpenChange={onOpenChange}>
      <div className={cn("flex min-w-0 max-w-full items-center", className)}>
        <Tooltip label={tooltip} anchorClassName="min-w-0">
          <PopoverTrigger ref={trigger} data-testid={`draft-${kind}-picker`} disabled={disabled}
            className={cn(selectTriggerVariants(), COMPOSER_PILL, "min-w-0 max-w-full", value === undefined && "text-muted-foreground")}>
            <Icon className={COMPOSER_PILL_ICON} aria-hidden />
            <span className="min-w-0 truncate">{value ?? heading}</span>
          </PopoverTrigger>
        </Tooltip>
        {value === undefined ? null : (
          <Tooltip label={clearLabel}>
            <button type="button" disabled={disabled}
              className={cn("flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50", FOCUS_RING)}
              onClick={() => {
                onOpenChange(false);
                onClear();
                trigger.current?.focus();
              }}>
              <X className="size-3.5" aria-hidden />
              <span className="sr-only">{clearLabel}</span>
            </button>
          </Tooltip>
        )}
      </div>
      <PopoverContent side="top" align="start" sideOffset={8} aria-label={heading}
        onOpenAutoFocus={(event) => {
          const current = event.currentTarget instanceof HTMLElement
            ? event.currentTarget.querySelector<HTMLElement>('button[aria-pressed="true"]:not(:disabled)') : null;
          if (current) {
            event.preventDefault();
            current.focus();
          }
        }}
        className="w-[360px] max-w-[calc(100vw-16px)] p-1.5">
        <p className="px-2 py-1 text-xs font-medium text-muted-foreground">{heading}</p>
        {children}
      </PopoverContent>
    </Popover>
  );
}

export function DraftFolderPicker({ groups, project, folder, disabled, online, menu, onMenu, onPickProject, onPickFolder, onClearProject, onClearFolder, onAddProject, onAddFolder }: {
  groups: readonly DraftFolderGroup[];
  project: DraftFolderGroup | undefined;
  folder: SpawnPathOption | undefined;
  disabled: boolean;
  online: boolean;
  menu: DraftLocationMenu | undefined;
  onMenu: (menu: DraftLocationMenu | undefined) => void;
  onPickProject: (projectKey: string) => void;
  onPickFolder: (projectKey: string, path: string) => void;
  onClearProject: () => void;
  onClearFolder: () => void;
  onAddProject: (() => void) | undefined;
  onAddFolder: (projectKey: string) => void;
}) {
  const t = useT();
  const chooseProject = t("spawn.draft.chooseProject");
  const chooseFolder = t("spawn.draft.chooseFolder");
  const toggle = (target: DraftLocationMenu, open: boolean) => {
    if (open) onMenu(target);
    else if (menu === target) onMenu(undefined);
  };

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <LocationMenu kind="project" heading={chooseProject} value={project?.name} icon={FolderKanban}
        tooltip={t(project ? "spawn.draft.changeProjectTooltip" : "spawn.draft.chooseProjectTooltip")}
        clearLabel={t("spawn.draft.clearProject")} onClear={onClearProject}
        open={menu === "project"} onOpenChange={(open) => toggle("project", open)} disabled={disabled} className="sm:max-w-48">
        <div className="scrollbar-monaco max-h-64 overflow-y-auto">
          {groups.map((group) => {
            const selected = group.key === project?.key;
            const Icon = selected ? Check : FolderKanban;
            return (
              <Tooltip key={group.key} label={group.name} anchorClassName="block w-full">
                <button type="button" aria-pressed={selected} className={ROW}
                  onClick={() => { onPickProject(group.key); onMenu(undefined); }}>
                  <Icon className="size-3.5 shrink-0" aria-hidden />
                  <span className="flex-1 truncate">{group.name}</span>
                </button>
              </Tooltip>
            );
          })}
        </div>
        {groups.length === 0 ? <p className="px-2 py-1 text-xs text-muted-foreground">{t("workspace.page.projectsEmpty")}</p> : null}
        {onAddProject === undefined ? null : (
          <button type="button" className={ROW} onClick={() => { onMenu(undefined); onAddProject(); }}>
            <Plus className="size-3.5 shrink-0" aria-hidden />{t("session.chatList.addProject")}
          </button>
        )}
      </LocationMenu>
      {project === undefined ? null : (
        <LocationMenu kind="folder" heading={chooseFolder} value={folder?.path} icon={FolderOpen}
          tooltip={t(folder ? "spawn.draft.changeFolderTooltip" : "spawn.draft.chooseFolderTooltip")}
          clearLabel={t("spawn.draft.clearFolder")} onClear={onClearFolder}
          open={menu === "folder"} onOpenChange={(open) => toggle("folder", open)} disabled={disabled} className="sm:max-w-96">
          <div className="scrollbar-monaco max-h-64 overflow-y-auto">
            {project.folders.map((option) => {
              const selected = folder !== undefined && normalizePath(folder.path) === normalizePath(option.path);
              const Icon = selected ? Check : FolderOpen;
              return (
                <button key={option.path} type="button" aria-pressed={selected}
                  disabled={!online} className={cn(ROW, "items-start font-mono")}
                  onClick={() => { onPickFolder(project.key, option.path); onMenu(undefined); }}>
                  <Icon className="size-3.5 shrink-0" aria-hidden />
                  <span className="min-w-0 break-all">{option.path}</span>
                </button>
              );
            })}
          </div>
          {project.folders.length === 0 ? <p className="px-2 py-1 text-xs text-muted-foreground">{t("project.panel.noFoldersHere")}</p> : null}
          {project.canAddFolder ? (
            <button type="button" className={ROW} onClick={() => { onMenu(undefined); onAddFolder(project.key); }}>
              <Plus className="size-3.5 shrink-0" aria-hidden />{t("spawn.draft.addFolder")}
            </button>
          ) : null}
        </LocationMenu>
      )}
    </div>
  );
}
