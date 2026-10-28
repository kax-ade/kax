import { TAB_HEIGHT } from "../../workbench/chrome.js";
import { useWindowChrome } from "../../platform/windowChrome.js";
import { ChatListToggle } from "./ChatListToggle.js";
import { DragSpacer } from "./DragSpacer.js";
import { GearCadreLogo } from "./GearCadreLogo.js";
import { LeftControlsHost } from "./LeftControlsHost.js";

/**
 * The chat list's first row, on every platform (owner, 2026-10-28): the left window controls where
 * there are any (macOS's traffic lights, a left-handed Linux layout's drawn buttons), the chat-list
 * toggle, and the Gear Cadre lockup to its right. Everything but the controls and the toggle moves
 * the window - the lockup included, since it sits inside the drag spacer and takes no pointer events.
 *
 * As tall as a tab strip, so it lines up with the editor column's first row beside it. The machine
 * selector, which used to open the column, is the second row now.
 *
 * Laid out after Gear Zero's sidebar head (`gear-zero-desktop`, `panels/Sidebar.tsx`): the mark
 * 20px tall, so the capitals beside it are the 9px Zero's guide asks for at that size.
 */
export function SidebarHead() {
  const chrome = useWindowChrome();
  // Drawn buttons on the left already end at the row's edge; anything else wants the toggle inset.
  const drawnLeft = chrome.active && !chrome.native && chrome.left.length > 0;
  return (
    <div data-sidebar-head className="flex shrink-0 items-stretch" style={{ height: TAB_HEIGHT }}>
      <LeftControlsHost />
      <ChatListToggle placement="sidebar" className={drawnLeft ? "ml-1 self-center" : "ml-2 self-center"} />
      <DragSpacer className="pl-2">
        <GearCadreLogo height={20} className="shrink-0" />
      </DragSpacer>
    </div>
  );
}
