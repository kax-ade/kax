import { useEffect, useRef } from "react";
import { ArrowLeft, Check, ChevronRight, ChevronUp, Folder, FolderOpen, Plus } from "lucide-react";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { COMPOSER_PILL, COMPOSER_PILL_ICON } from "../composer-chrome.js";
import { normalizePath } from "../machine-overview.js";
import type { SpawnPathOption } from "../session-list.js";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.js";
import { selectTriggerVariants } from "../ui/select.js";
import { Tooltip } from "../ui/tooltip.js";

export interface DraftFolderGroup {
  key: string;
  name: string;
  folders: readonly SpawnPathOption[];
  canAddFolder: boolean;
}

export type DraftLocationStep = { level: "projects" } | { level: "folders"; projectKey: string };

const ROW = "flex w-full min-w-0 items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs hover:bg-accent focus-visible:bg-accent disabled:opacity-50";

export function DraftFolderPicker({ groups, selectedProject, folder, disabled, online, step, onStep, onPick, onAddProject, onAddFolder }: {
  groups: readonly DraftFolderGroup[];
  selectedProject: string | undefined;
  folder: SpawnPathOption | undefined;
  disabled: boolean;
  online: boolean;
  step: DraftLocationStep | undefined;
  onStep: (step: DraftLocationStep | undefined) => void;
  onPick: (projectKey: string, path: string) => void;
  onAddProject: (() => void) | undefined;
  onAddFolder: (projectKey: string) => void;
}) {
  const t = useT();
  const project = step?.level === "folders" ? groups.find((group) => group.key === step.projectKey) : undefined;
  const chosen = groups.find((group) => group.key === selectedProject);
  const panel = useRef<HTMLDivElement>(null);
  const level = project === undefined ? "projects" : "folders";
  useEffect(() => {
    const element = panel.current;
    (element?.querySelector<HTMLElement>('[data-current="true"]:not(:disabled)')
      ?? element?.querySelector<HTMLElement>("button:not(:disabled)"))?.focus();
  }, [step, level]);

  return (
    <Popover open={step !== undefined && !disabled} onOpenChange={(next) => onStep(next ? { level: "projects" } : undefined)}>
      <PopoverTrigger aria-label={t("spawn.draft.locationAria")} disabled={disabled}
        className={cn(selectTriggerVariants(), COMPOSER_PILL, "max-w-full sm:max-w-[24rem]")}
        title={folder === undefined ? chosen?.name : `${chosen?.name ?? ""}: ${folder.path}`}>
        <FolderOpen className={COMPOSER_PILL_ICON} aria-hidden />
        <span className="truncate">
          {chosen?.name ?? t("spawn.draft.locationAria")}
          {folder === undefined ? null : <span className="text-muted-foreground">{" / "}{folder.path}</span>}
        </span>
        <ChevronUp className="size-4 shrink-0 opacity-50" aria-hidden />
      </PopoverTrigger>
      <PopoverContent ref={panel} side="top" align="start" sideOffset={8}
        aria-label={t("spawn.draft.locationAria")} className="w-[360px] max-w-[calc(100vw-16px)] p-1.5">
        {project === undefined ? (
          <>
            <p className="px-2 py-1 text-xs font-medium text-muted-foreground">{t("spawn.draft.chooseProject")}</p>
            <div role="group" aria-label={t("spawn.draft.chooseProject")} className="scrollbar-monaco max-h-64 overflow-y-auto">
              {groups.map((group) => (
                <button key={group.key} type="button" data-current={group.key === selectedProject || undefined} className={ROW}
                  title={group.name} onClick={() => onStep({ level: "folders", projectKey: group.key })}>
                  <Folder className="size-3.5 shrink-0" aria-hidden />
                  <span className="flex-1 truncate">{group.name}</span>
                  <ChevronRight className="size-3 shrink-0 opacity-50" aria-hidden />
                </button>
              ))}
            </div>
            {groups.length === 0 ? <p className="px-2 py-1 text-xs text-muted-foreground">{t("workspace.page.projectsEmpty")}</p> : null}
            {onAddProject === undefined ? null : (
              <button type="button" className={ROW} onClick={() => { onStep(undefined); onAddProject(); }}>
                <Plus className="size-3.5 shrink-0" aria-hidden />{t("session.chatList.addProject")}
              </button>
            )}
          </>
        ) : (
          <>
            <div className="mb-1 flex min-w-0 items-center gap-1 border-b pb-1">
              <Tooltip label={t("spawn.draft.backToProjects")}>
                <button type="button" aria-label={t("spawn.draft.backToProjects")}
                  className="rounded-sm p-1.5 hover:bg-accent" onClick={() => onStep({ level: "projects" })}>
                  <ArrowLeft className="size-3.5" aria-hidden />
                </button>
              </Tooltip>
              <span className="min-w-0 truncate text-xs font-medium">{project.name}</span>
            </div>
            <p className="px-2 py-1 text-xs text-muted-foreground">{t("spawn.draft.chooseFolder")}</p>
            <div role="group" aria-label={t("spawn.draft.chooseFolder")} className="scrollbar-monaco max-h-64 overflow-y-auto">
              {project.folders.map((option) => {
                const selected = project.key === selectedProject && folder !== undefined
                  && normalizePath(folder.path) === normalizePath(option.path);
                return (
                  <button key={option.path} type="button" aria-pressed={selected} data-current={selected || undefined}
                    disabled={!online} className={cn(ROW, "items-start font-mono")}
                    onClick={() => { onPick(project.key, option.path); onStep(undefined); }}>
                    {selected ? <Check className="size-3.5 shrink-0" aria-hidden /> : <FolderOpen className="size-3.5 shrink-0 opacity-60" aria-hidden />}
                    <span className="min-w-0 break-all">{option.path}</span>
                  </button>
                );
              })}
            </div>
            {project.folders.length === 0 ? <p className="px-2 py-1 text-xs text-muted-foreground">{t("project.panel.noFoldersHere")}</p> : null}
            {project.canAddFolder ? (
              <button type="button" className={ROW} onClick={() => { onStep(undefined); onAddFolder(project.key); }}>
                <Plus className="size-3.5 shrink-0" aria-hidden />{t("spawn.draft.addFolder")}
              </button>
            ) : null}
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}
