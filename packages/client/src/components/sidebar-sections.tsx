import { FolderTree, MessagesSquare, type LucideIcon } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import type { SidebarSectionId } from "../store/store.js";
import { ChatList } from "./ChatList.js";
import { ExplorerSection } from "./ExplorerSection.js";

export interface SidebarSectionProps {
  onOpenSession: (sessionId: string) => void;
  /** Extra content the shell hands down; only the projects tree takes any today. */
}

export interface SidebarSectionDef {
  id: SidebarSectionId;
  label: string;
  icon: LucideIcon;
  Section: (props: SidebarSectionProps) => ReactElement;
}

/**
 * The stacked sidebar sections, in render order.
 *
 * One list, read by both the rail (one toggle per entry, top to bottom) and the sidebar (one body
 * per visible entry). A third section is this entry plus a member of `SidebarSectionId`; neither
 * consumer has a parallel list to keep in step.
 */
export const SIDEBAR_SECTIONS: readonly SidebarSectionDef[] = [
  { id: "chat", label: "Chats", icon: MessagesSquare, Section: ChatList },
  // The id and the label deliberately differ. `explorer` is a persisted settings key
  // (`cadre.settings` -> `sidebarSections`), so renaming it would silently reset the preference of
  // anyone who has toggled this section; the label is "Projects" because that is what the section
  // holds, and "Explorer" is reserved for the file view.
  { id: "explorer", label: "Projects", icon: FolderTree, Section: ExplorerSection },
];
