import { useEffect, useMemo, useState } from "react";
import { Modal } from "../Modal.js";
import { cn } from "../../lib/utils.js";
import { canManageWorkspace, useActiveWorkspace } from "../use-active-workspace.js";
import { Button } from "../ui/button.js";
import { ConnectionSection } from "./ConnectionSection.js";
import { GeneralSection } from "./GeneralSection.js";
import { InviteSection } from "./InviteSection.js";
import { MachinesSection } from "./MachinesSection.js";
import { MembersSection } from "./MembersSection.js";

export type WorkspaceSection = "general" | "members" | "invite" | "connection" | "machines";

const LABELS: Record<WorkspaceSection, string> = {
  general: "General",
  members: "Members",
  invite: "Invite",
  connection: "Connection",
  machines: "Machines",
};

/** Everything a workspace has; the local context keeps only the two that are not about a workspace. */
const RELAY_SECTIONS: WorkspaceSection[] = ["general", "members", "invite", "connection", "machines"];
const LOCAL_SECTIONS: WorkspaceSection[] = ["connection", "machines"];

/**
 * The workspace-level home the shell did not have.
 *
 * Deliberately the same box as `SettingsModal` - same `Modal`, same 560x820, same navigation column
 * with `aria-current="page"` - because the two are the same *kind* of thing seen from two scopes: one
 * configures this client, this one configures the workspace it is looking at. A user who has opened
 * one should not have to learn the other.
 *
 * ## Two things it is not
 *
 * It is **not** a second app Settings. `RelayOnlySwitch`, the theme and the keybindings stay where
 * they are; what landed here from the retired `ConnectionBar`/`RelayControls` pair is only what had
 * no other home: Connect/Disconnect, the fan-out connect, and the machine roster with its sharing.
 *
 * It is **not** gated as a whole. Every section renders for every member, and the *controls* that
 * need `owner`/`admin` render disabled with a title saying so. A viewer who cannot see that renaming
 * and inviting exist has no way to know what to ask for, or whom - the members list beside the
 * disabled control is the answer to "whom".
 *
 * In a local (direct-daemon) context there is no workspace at all, so the workspace sections are not
 * merely disabled but absent, and the modal opens on Connection.
 */
export function WorkspaceSettingsModal({
  open,
  onClose,
  initialSection = "general",
  fetchImpl,
}: {
  open: boolean;
  onClose: () => void;
  initialSection?: WorkspaceSection;
  /** Test seam, threaded to the share panels and the member directory. */
  fetchImpl?: typeof fetch;
}) {
  const workspace = useActiveWorkspace();
  const canManage = canManageWorkspace(workspace);
  const sections = workspace.local ? LOCAL_SECTIONS : RELAY_SECTIONS;
  const fallback = sections[0];
  const [section, setSection] = useState<WorkspaceSection>(initialSection);

  // Re-seeded on open, like `SettingsModal`: an opening asks for a page ("Invite people..." asks for
  // Invite), and the page left behind by the previous opening is not that answer.
  useEffect(() => {
    if (open) setSection(initialSection);
  }, [open, initialSection]);

  /*
   * A section that is no longer offered cannot stay selected. Switching to a local context - or
   * losing the org tree - takes `general`, `members` and `invite` away underneath an open modal, and
   * without this the body would render nothing while the navigation showed no current page.
   */
  const current = useMemo(() => (sections.includes(section) ? section : fallback), [sections, section, fallback]);

  return (
    <Modal open={open} title="Workspace settings" onClose={onClose}>
      <div className="flex h-[560px] max-h-[80vh] w-[820px] max-w-[90vw]">
        <nav aria-label="workspace sections" className="scrollbar-monaco w-44 shrink-0 overflow-y-auto bg-accent p-2">
          <div className="truncate px-2 pb-2 text-sm font-semibold" title={workspace.workspaceId ?? workspace.name}>
            {workspace.name}
          </div>
          {sections.map((id) => (
            <button
              key={id}
              aria-current={id === current ? "page" : undefined}
              // `bg-background` for the selected row, not the `bg-accent` its sibling in
              // `SettingsModal` carries: this navigation column is itself `bg-accent`, so accent on
              // accent is the same pixels and the selection would be invisible.
              className={cn(
                "w-full rounded-md px-2 py-1 text-left text-xs",
                id === current ? "bg-background font-medium" : "hover:bg-background/60",
              )}
              onClick={() => setSection(id)}
            >
              {LABELS[id]}
            </button>
          ))}
        </nav>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex items-center justify-between px-4 py-2">
            <span className="text-sm font-medium">{LABELS[current]}</span>
            <Button variant="ghost" size="icon" aria-label="close workspace settings" onClick={onClose}>
              <span aria-hidden>&times;</span>
            </Button>
          </div>
          <div className="scrollbar-monaco flex-1 overflow-y-auto p-4">
            {current === "general" ? <GeneralSection workspace={workspace} canManage={canManage} /> : null}
            {current === "members" ? (
              <MembersSection workspace={workspace} canManage={canManage} fetchImpl={fetchImpl} />
            ) : null}
            {current === "invite" ? <InviteSection workspace={workspace} canManage={canManage} /> : null}
            {current === "connection" ? <ConnectionSection /> : null}
            {current === "machines" ? <MachinesSection fetchImpl={fetchImpl} /> : null}
          </div>
        </div>
      </div>
    </Modal>
  );
}
