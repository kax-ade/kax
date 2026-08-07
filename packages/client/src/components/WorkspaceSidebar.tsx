import { useSessionState } from "../react/context.js";
import { ProjectSwitcher } from "./ProjectSwitcher.js";
import { SIDEBAR_SECTIONS } from "./sidebar-sections.js";

/**
 * The sidebar shell: the project switcher, then the stacked sections.
 *
 * Which sections are on screen is state, not layout - the rail's toggles write it and it is
 * persisted - so this renders whatever `SIDEBAR_SECTIONS` says is visible and nothing else.
 *
 * Settings is not here: it is a rail icon, so the sidebar spends none of its width on an action
 * opened once a month.
 */
export function WorkspaceSidebar({
  onOpenSession,
}: {
  onOpenSession: (sessionId: string) => void;
}) {
  const sections = useSessionState((s) => s.sidebarSections);
  const visible = SIDEBAR_SECTIONS.filter((section) => sections[section.id]);

  return (
    <div className="flex w-72 shrink-0 flex-col border-r border-border bg-card text-sm">
      <ProjectSwitcher />
      <div className="flex min-h-0 flex-1 flex-col divide-y divide-border">
        {visible.length === 0 ? (
          <p className="p-3 text-xs text-muted-foreground">
            Every section is hidden. Use the icons at the top of the rail to bring one back.
          </p>
        ) : null}
        {visible.map(({ id, Section }) => (
          <Section key={id} onOpenSession={onOpenSession} />
        ))}
      </div>
    </div>
  );
}
