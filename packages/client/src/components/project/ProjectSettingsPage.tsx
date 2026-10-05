import { useRef } from "react";
import { useT, type MessageKey } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { normalizePath } from "../machine-overview.js";
import { NAV_ROW, navRowState } from "../ui/nav.js";
import { useChatListModel } from "../use-chat-list.js";
import type { ProjectEntry } from "../session-list.js";
import {
  openProjectSettings,
  type ProjectSettingsRoute,
  type ProjectSettingsSection,
} from "../workspacePages/route.js";
import { ProjectGeneralSection } from "./GeneralSection.js";
import { ProjectFoldersSection } from "./ProjectFoldersSection.js";
import { DeleteProjectSection } from "./DeleteProjectSection.js";
import { WorktreesSection } from "./WorktreesSection.js";

/**
 * Keys, not labels, and for `SettingsModal`'s reason: the array is module scope, so resolving the text
 * here would translate it once at import and pin the rail to whatever language the app launched in.
 */
const SECTIONS = [
  { id: "general", labelKey: "project.settings.general" },
  { id: "worktrees", labelKey: "project.worktrees.section" },
] as const satisfies readonly { id: ProjectSettingsSection; labelKey: MessageKey }[];

/**
 * Find the project a route names, **following it** when its key changes under the panel.
 *
 * A project's key is not permanent. An inferred folder becomes a registered project -- a new key --
 * the moment a folder is added to it; a local project whose root folder is removed is re-keyed to the
 * folder the daemon promoted (`ProjectRegistry::remove`). Both happen *from this panel*, so a lookup by
 * the opening key alone would answer "this project no longer exists" in reply to the reader's own
 * edit. So the last entry seen is remembered, and when its key has gone the panel follows it to the
 * entry that holds it now -- narrowly, see below.
 */
function useFollowedEntry(entryKey: string): ProjectEntry | undefined {
  const { entries } = useChatListModel();
  const last = useRef<ProjectEntry | undefined>(undefined);
  let found = entries.find((entry) => entry.key === (last.current?.key ?? entryKey))
    ?? entries.find((entry) => entry.key === entryKey);
  /*
    Only a **local** project is followed, and only by what identifies it exactly. A workspace project's
    key is its relay id, which an edit here never changes -- so a workspace project that has gone is
    gone, and following one of its folders would land on whichever *other* project holds that folder
    now. A local project is followed by its folders' daemon ids, which are per machine; an inferred
    one (no record yet) by its own folder, which is what registering it keeps.
  */
  const seen = last.current;
  if (found === undefined && seen !== undefined && seen.orgProject === undefined) {
    const ids = new Set(seen.checkouts.map((held) => `${held.project.machineId}:${held.project.projectId}`));
    // Only an entry whose *root* was one of this project's folders: the folder the daemon promoted
    // when the root went. An entry that merely holds one of them now (a folder moved into another
    // project from elsewhere) is that other project, and following it would edit the wrong one.
    found = entries.find((entry) => entry.orgProject === undefined
      && entry.checkouts.some((held) => held.project.projectId === entry.key
        && ids.has(`${held.project.machineId}:${held.project.projectId}`)));
    if (found === undefined && seen.kind === "inferred" && seen.path !== undefined) {
      const path = normalizePath(seen.path);
      found = entries.find((entry) => entry.orgProject === undefined && entry.kind !== "none"
        && entry.path !== undefined && normalizePath(entry.path) === path);
    }
  }
  if (found !== undefined) last.current = found;
  return found;
}

/**
 * **Edit project, as a panel in the editor area** -- the surface a new chat gets, and the place the
 * project's name, folders and worktrees are changed.
 *
 * It replaces `ProjectSettingsModal`, and keeps its rail: General, now the name *and* the project's
 * folders -- this machine's, which can be added to and removed, above every other machine's, so the
 * whole footprint is on one screen -- and Worktrees.
 */
export function ProjectSettingsPage({ route }: { route: ProjectSettingsRoute }) {
  const t = useT();
  const entry = useFollowedEntry(route.entryKey);
  if (entry === undefined) {
    return (
      <div className="p-6">
        <p role="status" className="text-sm text-muted-foreground">
          {t("project.panel.gone", { name: route.projectName })}
        </p>
      </div>
    );
  }
  const machineId = route.machineId ?? entry.checkouts[0]?.project.machineId;
  return (
    <ProjectEditPanel
      entry={entry}
      machineId={machineId}
      machineName={route.machineId === undefined ? undefined : route.machineName}
      section={route.section}
      onSection={(section) => openProjectSettings({
        entryKey: entry.key,
        projectName: route.projectName,
        ...(route.machineId === undefined ? {} : { machineId: route.machineId }),
        ...(route.machineName === undefined ? {} : { machineName: route.machineName }),
        section,
      })}
    />
  );
}

/**
 * The panel's body for a resolved project. Exported so scenarios and tests can hand it an entry
 * directly, the way the machine page shots hand theirs a route.
 */
export function ProjectEditPanel({
  entry,
  machineId,
  machineName,
  section,
  onSection,
}: {
  entry: ProjectEntry;
  machineId: string | undefined;
  machineName: string | undefined;
  section: ProjectSettingsSection;
  onSection: (section: ProjectSettingsSection) => void;
}) {
  const t = useT();
  const current = SECTIONS.find((s) => s.id === section) ?? SECTIONS[0];
  return (
    <div className="flex h-full" data-cadre-project-panel="">
      <nav aria-label={t("project.settings.navAria")} className="scrollbar-monaco w-44 shrink-0 overflow-y-auto bg-accent p-2">
        {/* The project's name heads the rail: it is the one place that says *which* project, and it is
            what a reader watches change when a rename lands. */}
        <div className="truncate px-2 pb-2 text-sm font-semibold" title={entry.path ?? entry.key}>{entry.name}</div>
        {SECTIONS.map((s) => (
          <button
            key={s.id}
            type="button"
            aria-current={s.id === current.id ? "page" : undefined}
            className={cn(NAV_ROW, "px-2", navRowState(s.id === current.id))}
            onClick={() => onSection(s.id)}
          >
            {t(s.labelKey)}
          </button>
        ))}
      </nav>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex items-center gap-2 px-4 py-2">
          <span className="min-w-0 truncate text-sm font-medium">{t(current.labelKey)}</span>
        </div>
        <div className="scrollbar-monaco flex-1 overflow-y-auto p-4">
          {current.id === "general" ? (
            <div className="flex max-w-2xl flex-col gap-4">
              <ProjectGeneralSection entry={entry} />
              <ProjectFoldersSection entry={entry} machineId={machineId} machineName={machineName} />
              <DeleteProjectSection entry={entry} />
            </div>
          ) : null}
          {current.id === "worktrees" ? <WorktreesSection entry={entry} /> : null}
        </div>
      </div>
    </div>
  );
}
