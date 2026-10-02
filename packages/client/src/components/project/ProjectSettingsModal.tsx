import { useState } from "react";
import { useT, type MessageKey } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { Modal } from "../Modal.js";
import { Button } from "../ui/button.js";
import type { ProjectEntry } from "../session-list.js";
import { ProjectGeneralSection } from "./GeneralSection.js";
import { WorktreesSection } from "./WorktreesSection.js";
import { NAV_ROW, navRowState } from "../ui/nav.js";
import { X } from "lucide-react";

/**
 * Which page of project settings is open.
 *
 * A union, named rather than inlined -- `MachineSettingsModal`'s was written the same way and recorded
 * what the second member cost: a member here, an entry in {@link SECTIONS}, and one render line
 * below. Nothing else in this file knows how many sections there are. `worktrees` is the second
 * member, and it cost exactly that (#1138).
 */
export type ProjectSection = "general" | "worktrees";

/**
 * Keys, not labels, and for `SettingsModal`'s reason: the array is module scope, so resolving the
 * text here would translate it once at import and pin the rail to whatever language the app launched
 * in.
 */
const SECTIONS = [
  { id: "general", labelKey: "project.settings.general" },
  { id: "worktrees", labelKey: "project.worktrees.section" },
] as const satisfies readonly {
  id: ProjectSection;
  labelKey: MessageKey;
}[];

/**
 * Per-project settings, opened from `Project settings…` in the switcher's menu.
 *
 * The same box as `SettingsModal` and `MachineSettingsModal` -- same `Modal`, same 560x820, same
 * navigation column with `aria-current="page"` -- because they are one kind of thing seen at three
 * scopes: this client, one machine in it, and one project of it. Somebody who has opened either of
 * the others should not have to learn this one. (The workspace scope is a *page* now, not a box:
 * see `workspacePages/WorkspaceSettingsPage`.)
 *
 * ## The project arrives as a prop, and that is what keeps it fresh
 *
 * `entry` is the switcher's own `active`, which it re-derives from `useChatListModel` on every store
 * change -- so a rename (this user's, or a colleague's landing in the next `GET /org`) reaches this
 * page as a new prop rather than having to be pushed into local state. Looking the project up here
 * instead would mean a second subscription to the same model and a second answer to "which project
 * is this", which is the disagreement `useActiveWorkspace` exists to prevent one scope up.
 *
 * The switcher only renders this while it *has* an active entry, so there is no "the project is gone"
 * state to draw: a project deleted underneath an open dialog unmounts it.
 *
 * Mounted only while open, like `MachineSettingsButton`'s modal and unlike the two singletons: this
 * one is per project, so an always-mounted version would hold one modal per project anybody ever
 * opened. That is also why the render-phase re-seed those two carry is absent here -- a fresh mount
 * reads `initialSection` correctly by construction.
 */
export function ProjectSettingsModal({
  open,
  entry,
  onClose,
  initialSection = "general",
}: {
  open: boolean;
  /** The project being configured, live from the switcher's model. */
  entry: ProjectEntry;
  onClose: () => void;
  initialSection?: ProjectSection;
}) {
  const t = useT();
  const [section, setSection] = useState<ProjectSection>(initialSection);
  const current = SECTIONS.find((s) => s.id === section) ?? SECTIONS[0];

  return (
    <Modal open={open} title={t("project.settings.title")} onClose={onClose}>
      <div className="flex h-[560px] max-h-[80vh] w-[820px] max-w-[90vw]">
        <nav
          aria-label={t("project.settings.navAria")}
          className="scrollbar-monaco w-44 shrink-0 overflow-y-auto bg-accent p-2"
        >
          {/* The project's name, not "Project settings": the rail heading is the one place that says
              *which* project is being configured, and it is also what a reader watches change when
              the rename lands. */}
          <div className="truncate px-2 pb-2 text-sm font-semibold" title={entry.path ?? entry.key}>
            {entry.name}
          </div>
          {SECTIONS.map((s) => (
            <button
              key={s.id}
              type="button"
              aria-current={s.id === current.id ? "page" : undefined}
              // `bg-background` for the selected row, like its three siblings: this column is itself
              // `bg-accent`, so accent on accent would make the selection invisible.
              className={cn(NAV_ROW, "px-2", navRowState(s.id === current.id))}
              onClick={() => setSection(s.id)}
            >
              {t(s.labelKey)}
            </button>
          ))}
        </nav>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex items-center justify-between px-4 py-2">
            <span className="text-sm font-medium">{t(current.labelKey)}</span>
            <Button variant="ghost" size="icon" aria-label={t("project.settings.closeAria")} onClick={onClose}>
              <X aria-hidden />
            </Button>
          </div>
          <div className="scrollbar-monaco flex-1 overflow-y-auto p-4">
            {current.id === "general" ? <ProjectGeneralSection entry={entry} /> : null}
            {current.id === "worktrees" ? <WorktreesSection entry={entry} /> : null}
          </div>
        </div>
      </div>
    </Modal>
  );
}
