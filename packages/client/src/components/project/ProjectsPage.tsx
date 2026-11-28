import { Pencil, Plus } from "lucide-react";
import { useT } from "../../i18n/index.js";
import { useSessionState } from "../../react/context.js";
import { openNewProject, openProjectSettings } from "../workspacePages/route.js";
import { useChatListModel } from "../use-chat-list.js";
import { useAddProjectTarget } from "./addProjectTarget.js";
import { FOCUS_RING } from "../ui/focus.js";
import { HIT_TARGET_24 } from "../ui/hit-target.js";

/** All registered projects in the active context, independent of the selected machine. */
export function ProjectsPage() {
  const t = useT();
  const model = useChatListModel();
  const target = useAddProjectTarget();
  const activeMachineId = useSessionState((state) => state.activeMachineId);
  const projects = model.entries.filter((entry) => entry.kind === "registered");

  return (
    <main className="flex h-full min-h-0 flex-col" data-testid="projects-page">
      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-divider px-5 py-3">
        <div className="min-w-0">
          <p className="text-sm font-semibold">{t("workspace.page.projectsTitle")}</p>
          <p className="text-xs text-muted-foreground">{t("workspace.page.projectsCount", { count: projects.length })}</p>
        </div>
        {target.kind === "local" || target.kind === "org" ? (
          <button
            type="button"
            aria-label={t("session.chatList.addProjectAria")}
            className={`inline-flex shrink-0 items-center gap-1 rounded-md border border-divider px-2 py-1 text-xs hover:bg-accent ${FOCUS_RING}`}
            onClick={() => openNewProject(target)}
          >
            <Plus className="h-3.5 w-3.5" aria-hidden />
            {t("session.chatList.addProject")}
          </button>
        ) : null}
      </div>
      <div className="scrollbar-monaco min-h-0 flex-1 overflow-y-auto p-4">
        {projects.length === 0 ? (
          <p role="status" className="text-sm text-muted-foreground">{t("workspace.page.projectsEmpty")}</p>
        ) : (
          <ul aria-label={t("workspace.page.projectsAria")} className="grid gap-2">
            {projects.map((entry) => {
              const remoteCheckouts = entry.orgProject?.checkouts ?? [];
              const checkoutCount = remoteCheckouts.length > 0 ? remoteCheckouts.length : entry.checkouts.length;
              const preferredLocal = entry.checkouts.find(({ project }) => project.machineId === activeMachineId)
                ?? entry.checkouts[0];
              const preferredRemote = remoteCheckouts.find(({ machineId }) => machineId === activeMachineId)
                ?? remoteCheckouts[0];
              const preferredMachineId = preferredLocal?.project.machineId ?? preferredRemote?.machineId;
              return (
                <li key={entry.key} className="flex items-center gap-3 rounded-md border border-divider px-3 py-2">
                  <button
                    type="button"
                    className={`min-w-0 flex-1 text-left ${FOCUS_RING}`}
                    aria-label={entry.name}
                    onClick={() => openProjectSettings({
                      entryKey: entry.key,
                      projectName: entry.name,
                      ...(preferredMachineId === undefined ? {} : { machineId: preferredMachineId }),
                    })}
                  >
                    <span className="block truncate text-sm font-medium">{entry.name}</span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {t("workspace.page.projectDetails", { checkouts: checkoutCount, sessions: entry.sessionCount })}
                    </span>
                  </button>
                  <button
                    type="button"
                    aria-label={t("workspace.page.editProjectAria", { name: entry.name })}
                    className={`shrink-0 rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground ${HIT_TARGET_24} ${FOCUS_RING}`}
                    onClick={() => openProjectSettings({
                      entryKey: entry.key,
                      projectName: entry.name,
                      ...(preferredMachineId === undefined ? {} : { machineId: preferredMachineId }),
                    })}
                  >
                    <Pencil className="h-4 w-4" aria-hidden />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </main>
  );
}
