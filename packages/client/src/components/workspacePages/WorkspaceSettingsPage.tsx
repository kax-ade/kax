/**
 * Everything a workspace can be configured to be, on one scrolling page.
 *
 * Replaces `WorkspaceSettingsModal`, a 560x820 dialog with a five-row section nav down its left
 * side. Two things changed, and only one of them is layout:
 *
 * - **Members left.** It is a roster, not a setting - the thing you open to find out who can do
 *   what here - and it was two clicks deep behind a dropdown. It is its own page now
 *   (`MembersPage`), reachable from the same nav that reaches this one.
 * - **The remaining four stack instead of switching.** With Members gone there are four sections
 *   and none of them is long, so a nav column would be a control whose entire job is to hide three
 *   headings you could otherwise see. Scrolling is the cheaper affordance, and it is why `anchor`
 *   below exists rather than a selected-section state.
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
 * renaming and inviting exist has no way to know what to ask for, or whom - and the Members page
 * beside this one is the answer to "whom".
 *
 * In a local (direct-daemon) context there is no workspace at all, so the workspace sections are
 * not merely disabled but absent.
 */

import { useEffect, useRef } from "react";
import { useT, type MessageKey } from "../../i18n/index.js";
import {
  canManageWorkspace,
  useActiveWorkspace,
} from "../use-active-workspace.js";
import { ConnectionSection } from "../workspace/ConnectionSection.js";
import { GeneralSection } from "../workspace/GeneralSection.js";
import { InviteSection } from "../workspace/InviteSection.js";
import { MachinesSection } from "../workspace/MachinesSection.js";
import type { WorkspaceSettingsAnchor } from "./route.js";

/*
 * Keys, not the words. The page's title comes from the catalog, so headings left as English
 * literals put a translated title over four untranslated ones - a page that looks half-shipped in
 * every locale but this one. `WorkspacePageHost` holds the same map for the page titles.
 */
const LABELS: Record<WorkspaceSettingsAnchor, MessageKey> = {
  general: "workspace.section.general",
  invite: "workspace.section.invite",
  connection: "workspace.section.connection",
  machines: "workspace.section.machines",
};

/** Everything a workspace has; the local context keeps only the two that are not about a workspace. */
const RELAY_SECTIONS: WorkspaceSettingsAnchor[] = ["general", "invite", "connection", "machines"];
const LOCAL_SECTIONS: WorkspaceSettingsAnchor[] = ["connection", "machines"];

export function WorkspaceSettingsPage({
  anchor,
  nonce,
  fetchImpl,
}: {
  /** Section to scroll to, from the caller that opened the page. `undefined` means the top. */
  anchor?: WorkspaceSettingsAnchor;
  /** Changes on every open request, so a repeat of the same anchor scrolls again. See `route.ts`. */
  nonce?: number;
  /** Test seam, threaded to the share panels. */
  fetchImpl?: typeof fetch;
}) {
  const t = useT();
  const workspace = useActiveWorkspace();
  const canManage = canManageWorkspace(workspace);
  const sections = workspace.local ? LOCAL_SECTIONS : RELAY_SECTIONS;
  const scroller = useRef<HTMLDivElement>(null);

  /*
   * Scroll to the section the caller asked for - "Invite people..." in the workspace menu is the
   * only one today, and it is the reason a page replacing a modal did not lose that shortcut.
   *
   * Guarded on the section still existing: a local context has no Invite heading, and scrolling to
   * `null` would silently leave the reader at the top with no idea their request was dropped.
   * `scrollIntoView` is absent in jsdom, hence the check rather than a bare call.
   */
  useEffect(() => {
    if (!anchor) return;
    const node = scroller.current?.querySelector(`[data-workspace-section="${anchor}"]`);
    if (node instanceof HTMLElement) node.scrollIntoView?.({ block: "start" });
  }, [anchor, nonce]);

  return (
    <div ref={scroller} className="scrollbar-monaco h-full overflow-y-auto px-4 py-3">
      <div className="mx-auto grid max-w-2xl gap-6">
        <div
          className="truncate text-sm font-semibold"
          title={workspace.workspaceId ?? workspace.name}
        >
          {workspace.name}
        </div>
        {sections.map((id) => (
          <section key={id} data-workspace-section={id} className="grid gap-2">
            <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {t(LABELS[id])}
            </h2>
            {id === "general" ? (
              <GeneralSection workspace={workspace} canManage={canManage} />
            ) : null}
            {id === "invite" ? <InviteSection workspace={workspace} canManage={canManage} /> : null}
            {id === "connection" ? <ConnectionSection /> : null}
            {id === "machines" ? <MachinesSection fetchImpl={fetchImpl} /> : null}
          </section>
        ))}
      </div>
    </div>
  );
}
