/**
 * The four places the sidebar can send you, between the workspace title and the chat list.
 *
 * # Why it sits there
 *
 * Search, Settings and Members are all *about the workspace named directly above them* - even
 * search, which spans every machine in it. Below the title and above the chat list is the one spot
 * that reads as "this scope, these things"; below the chat list it would read as a footer, and in
 * the dropdown (where two of the three used to live) it reads as nowhere at all.
 *
 * # Why the rows are toggles
 *
 * A row that only ever opened would leave the close button as the sole way back, and the second
 * press of a control that is visibly already on is a request to turn it off in every other part of
 * this app. `aria-current="page"` marks the open one, which is the affordance the retired workspace
 * settings modal used for its section nav, and the one `MachineSettingsModal` still uses for its.
 */

import { Puzzle, Search, Settings, Users } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useT, type MessageKey } from "../i18n/index.js";
import { cn } from "../lib/utils.js";
import { requestSearch } from "../search/intent.js";
import {
  toggleWorkspacePage,
  useWorkspacePage,
  type PlainWorkspacePageId,
} from "./workspacePages/route.js";

/**
 * `PlainWorkspacePageId`, so this list cannot grow a row for the machine page: that one needs a
 * machine, and the nav is a list of destinations that are reached by name alone. A machine's
 * settings are reached from the machine.
 */
const ROWS: { id: PlainWorkspacePageId; icon: LucideIcon; label: MessageKey }[] = [
  { id: "search", icon: Search, label: "workspace.nav.search" },
  { id: "plugins", icon: Puzzle, label: "workspace.nav.plugins" },
  { id: "settings", icon: Settings, label: "workspace.nav.settings" },
  { id: "members", icon: Users, label: "workspace.nav.members" },
];

export function WorkspaceNav() {
  const t = useT();
  const open = useWorkspacePage();

  return (
    <nav aria-label={t("workspace.nav.regionAria")} className="grid gap-0.5 px-2 pb-2">
      {ROWS.map(({ id, icon: Icon, label }) => {
        const current = open === id;
        return (
          <button
            key={id}
            type="button"
            aria-current={current ? "page" : undefined}
            className={cn(
              "flex items-center gap-2 rounded-md px-2 py-1 text-left text-sm hover:bg-accent",
              current && "bg-accent text-accent-foreground",
            )}
            onClick={() => {
              toggleWorkspacePage(id);
              // Opening Search from here should leave the caret in the box, the same as the chord
              // does. `run: false` because an empty query is not a search - the page comes up ready
              // to type in, not reporting nothing found.
              if (id === "search" && !current) requestSearch({ query: "", run: false });
            }}
          >
            <Icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <span className="min-w-0 truncate">{t(label)}</span>
          </button>
        );
      })}
    </nav>
  );
}
