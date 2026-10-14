/**
 * Everything a workspace is and who is in it, on one page with a rail down its left side.
 *
 * # History, because the shape has moved twice
 *
 * It began as `WorkspaceSettingsModal`, a 560x820 dialog with a five-row section nav. That became two
 * pages: this one, stacking four sections in one scroll, and `MembersPage`, the roster, with a nav
 * row of its own. Two pages about one workspace meant two titles, two nav rows marking two places,
 * and a reader on one with no way to the other but back out through the sidebar.
 *
 * So they are one page again, and the rail came back with them - this time the same rail the
 * machine page and the app/project settings already draw (`NAV_ROW`, `bg-accent`, `aria-current`),
 * because five sections of which one is a whole roster is past the size where stacking them is the
 * cheaper affordance. A caller that used to *scroll* to a heading (Invite people…, a machine page's
 * way back to Machines before that page got its own close) now *selects* it; `section` is the same
 * contract with a better name.
 *
 * Members is the rail's last entry, reached from inside the page. It had a nav row of its own while it
 * was a page; the sidebar's Settings row opens this page now, and the roster is one rail click down.
 *
 * ## Two things it is not
 *
 * It is **not** a second app Settings. `RelayOnlySwitch`, the theme and the keybindings stay in
 * `SettingsModal`; what landed here from the retired `ConnectionBar`/`RelayControls` pair is only
 * what had no other home: Connect/Disconnect, the fan-out connect, and the machine roster with its
 * sharing.
 *
 * It is **not** gated as a whole. Every section renders for every member, and the *controls* that
 * need `owner`/`admin` render disabled with a title saying so. A viewer who cannot see that
 * renaming and inviting exist has no way to know what to ask for, or whom - and Members, one rail
 * row down, is the answer to "whom".
 *
 * In a local (direct-daemon) context there is no workspace at all, so General and Invite are not
 * merely disabled but absent. Members stays, to say there is nobody here, because it is still a
 * section of the one settings page and a page that dropped it would be a smaller page than a local
 * workspace deserves.
 */

import { useState } from "react";
import { useT, type MessageKey } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import {
  canManageWorkspace,
  useActiveWorkspace,
} from "../use-active-workspace.js";
import { ConnectionSection } from "../workspace/ConnectionSection.js";
import { GeneralSection } from "../workspace/GeneralSection.js";
import { InviteSection } from "../workspace/InviteSection.js";
import { MachinesSection } from "../workspace/MachinesSection.js";
import { MembersPage } from "./MembersPage.js";
import { selectWorkspaceSettingsSection, type WorkspaceSettingsSection } from "./route.js";
import { NAV_ROW, navRowState } from "../ui/nav.js";
import { useRemoteFeatures } from "../use-remote-features.js";

/*
 * Keys, not the words. The page's title comes from the catalog, so labels left as English literals
 * put a translated title over untranslated rail rows - a page that looks half-shipped in every
 * locale but this one. `WorkspacePageHost` holds the same map for the page titles.
 */
const LABELS: Record<WorkspaceSettingsSection, MessageKey> = {
  general: "workspace.section.general",
  invite: "workspace.section.invite",
  connection: "workspace.section.connection",
  machines: "workspace.section.machines",
  members: "workspace.section.members",
};

/** Everything a workspace has; the local context keeps only what is not about a workspace. */
const RELAY_SECTIONS: WorkspaceSettingsSection[] = ["general", "invite", "connection", "machines", "members"];
const LOCAL_SECTIONS: WorkspaceSettingsSection[] = ["connection", "machines", "members"];
const LOCAL_ONLY_SECTIONS: WorkspaceSettingsSection[] = ["connection", "members"];

/**
 * The section a request lands on: the one asked for when this context offers it, else the first.
 *
 * Falling back rather than rendering nothing, because a local context has no Invite: a request for
 * it (a stale menu, a route that outlived a context switch) should show *a* page of settings, not an
 * empty pane under a rail with nothing marked.
 */
function landOn(
  sections: readonly WorkspaceSettingsSection[],
  wanted: WorkspaceSettingsSection | undefined,
): WorkspaceSettingsSection {
  return wanted !== undefined && sections.includes(wanted) ? wanted : sections[0];
}

export function WorkspaceSettingsPage({
  section: requested,
  nonce,
  fetchImpl,
}: {
  /** Section to open on, from the caller that opened the page. `undefined` means the first. */
  section?: WorkspaceSettingsSection;
  /** Changes on every open request, so a repeat of the same section is honoured again. See `route.ts`. */
  nonce?: number;
  /** A test seam, forwarded to the Members roster's relay reads. */
  fetchImpl?: typeof fetch;
}) {
  const t = useT();
  const workspace = useActiveWorkspace();
  const canManage = canManageWorkspace(workspace);
  const remote = useRemoteFeatures();
  // Machines, in a local context, is only an invitation to join a server - which is hidden while
  // remote workspaces are off, so the section would point at a control that is not there.
  const sections = workspace.local ? (remote ? LOCAL_SECTIONS : LOCAL_ONLY_SECTIONS) : RELAY_SECTIONS;

  /*
   * Local state seeded from the request, and re-seeded only when a *caller* asks again (a new
   * nonce) - `MachineSettingsPage` documents why this is not read off the route every render: the
   * rail has to work on a page rendered on its own, which the scenario registry and every unit case
   * do. Adjusted during render rather than in an effect, so a second request never paints one frame
   * on the old section first.
   */
  const [chosen, setChosen] = useState<WorkspaceSettingsSection | undefined>(requested);
  const [seen, setSeen] = useState(nonce);
  if (seen !== nonce) {
    setSeen(nonce);
    setChosen(requested);
  }
  // Resolved every render rather than stored, so a context switch that removes the chosen section
  // (relay -> local while on Invite) falls back instead of leaving the rail with nothing marked -
  // and switching back lands on Invite again, because the choice itself was never overwritten.
  // The nav cannot be misled by that: Members, the one section it marks separately, is offered in
  // every context, so it is never the one fallen back from.
  const current = landOn(sections, chosen);

  function choose(next: WorkspaceSettingsSection): void {
    setChosen(next);
    // Tell the route too, so the sidebar's Settings row stays marked while the rail moves about.
    selectWorkspaceSettingsSection(next);
  }

  return (
    <div className="flex h-full">
      <nav
        aria-label={t("workspace.page.settingsNavAria")}
        className="scrollbar-monaco w-44 shrink-0 overflow-y-auto bg-accent p-2"
      >
        {/* The workspace's name at the top of the rail, as `ProjectSettingsModal` does for a project:
            the page header says "Workspace settings", and this is the one place that says *which*
            workspace. The id in the tooltip, because two workspaces can share a name. */}
        <div
          className="truncate px-2 pb-2 text-sm font-semibold"
          title={workspace.workspaceId ?? workspace.name}
        >
          {workspace.name}
        </div>
        {sections.map((id) => (
          <button
            key={id}
            type="button"
            aria-current={id === current ? "page" : undefined}
            // `bg-background` for the selected row, like its siblings: the rail is `bg-accent`,
            // so accent on accent would make the selection invisible.
            className={cn(NAV_ROW, "px-2", navRowState(id === current))}
            onClick={() => choose(id)}
          >
            {t(LABELS[id])}
          </button>
        ))}
      </nav>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex items-center gap-2 px-4 py-2">
          <h2 className="min-w-0 truncate text-sm font-medium">{t(LABELS[current])}</h2>
        </div>
        {/* `data-workspace-section` names the open section, for the e2e specs and the scenario
            driver: they wait for *a* section rather than for one translated heading.

            Keyed on the section so each one gets a fresh scroller: one shared node would carry the
            Machines roster's scroll offset into Members and open it part-way down its list. */}
        <section
          key={current}
          data-workspace-section={current}
          className="scrollbar-monaco min-h-0 flex-1 overflow-y-auto p-4"
        >
          <div className="mx-auto grid max-w-2xl gap-2">
            {current === "general" ? (
              <GeneralSection workspace={workspace} canManage={canManage} />
            ) : null}
            {current === "invite" ? <InviteSection workspace={workspace} canManage={canManage} /> : null}
            {current === "connection" ? <ConnectionSection /> : null}
            {current === "machines" ? <MachinesSection /> : null}
            {current === "members" ? <MembersPage fetchImpl={fetchImpl} /> : null}
          </div>
        </section>
      </div>
    </div>
  );
}
