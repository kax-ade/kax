import { Settings } from "lucide-react";
import { useSessionState } from "../react/context.js";
import { ProjectSwitcher } from "./ProjectSwitcher.js";
import { SIDEBAR_SECTIONS } from "./sidebar-sections.js";
import { Button } from "./ui/button.js";

/**
 * The sidebar shell: the project switcher, then the stacked sections, then settings.
 *
 * Which sections are on screen is state, not layout - the rail's toggles write it and it is
 * persisted - so this renders whatever `SIDEBAR_SECTIONS` says is visible and nothing else.
 */
export function WorkspaceSidebar({
  onOpenSession,
  onOpenSettings,
}: {
  onOpenSession: (sessionId: string) => void;
  onOpenSettings?: () => void;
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
      <Button
        type="button"
        variant="ghost"
        aria-label="open settings"
        className="justify-start gap-2 rounded-none border-t border-border"
        onClick={() => onOpenSettings?.()}
      >
        <Settings className="h-3.5 w-3.5" aria-hidden /> Settings
      </Button>
    </div>
  );
}
