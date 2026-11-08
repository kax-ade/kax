import { TAB_HEIGHT } from "../../workbench/chrome.js";
import { useWindowChrome } from "../../platform/windowChrome.js";
import { ChatListToggle } from "./ChatListToggle.js";
import { DragSpacer } from "./DragSpacer.js";
import { GearCadreLogo } from "./GearCadreLogo.js";
import { LeftControlsHost } from "./LeftControlsHost.js";

/**
 * The chat list's first row: the Gear Cadre lockup and, outside macOS, the sidebar toggle and any
 * left-hand window controls. The lockup moves the window, since it sits inside a drag spacer and
 * takes no pointer events.
 *
 * As tall as a tab strip, so it lines up with the editor column's first row beside it. The machine
 * selector, which used to open the column, is the second row now.
 *
 * Laid out after Gear Zero's sidebar head (`gear-zero-desktop`, `panels/Sidebar.tsx`): the mark
 * 20px tall, so the capitals beside it are the 9px Zero's guide asks for at that size.
 */
export function SidebarHead({ hideWindowControls = false }: { hideWindowControls?: boolean }) {
  const chrome = useWindowChrome();
  // Drawn buttons on the left already end at the row's edge; anything else wants the toggle inset.
  const drawnLeft = chrome.active && !chrome.native && chrome.left.length > 0;
  return (
    <div data-sidebar-head className="flex shrink-0 items-stretch" style={{ height: TAB_HEIGHT }}>
      {hideWindowControls ? null : <LeftControlsHost />}
      {chrome.native ? null : <ChatListToggle placement="sidebar" className={drawnLeft ? "ml-1 self-center" : "ml-2 self-center"} />}
      <DragSpacer className="pl-2">
        <GearCadreLogo height={20} className="shrink-0" />
      </DragSpacer>
    </div>
  );
}
