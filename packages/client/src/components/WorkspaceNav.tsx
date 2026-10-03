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

import { Archive, Puzzle, Search, Settings, Users } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useT, type MessageKey } from "../i18n/index.js";
import { cn } from "../lib/utils.js";
import { useSessionState } from "../react/context.js";
import type { ConnectionState } from "../store/context.js";
import { requestSearch } from "../search/intent.js";
import {
  closeWorkspacePage,
  openWorkspacePage,
  useWorkspaceRoute,
  type PlainWorkspacePageId,
  type WorkspaceRoute,
} from "./workspacePages/route.js";

/**
 * Where a row goes: a page by name, or `members`, which is not a page of its own any more.
 *
 * The roster is a section of the workspace settings page (its rail's last entry), but it keeps its
 * row here: "who can do what" is what a person opens this app with when access is the problem, and
 * one click to it is the reason it was split out of the old settings dialog in the first place.
 * Merging the pages was about having one place, not about burying the roster a click deeper again.
 *
 * `PlainWorkspacePageId` otherwise, so this list cannot grow a row for the machine page: that one
 * needs a machine, and the nav is a list of destinations that are reached by name alone. A machine's
 * settings are reached from the machine.
 */
type NavTarget = PlainWorkspacePageId | "members";

/**
 * Is this row's destination the one on screen?
 *
 * Settings and Members are one page, told apart by the rail's position - which the page writes back
 * into the route as the reader moves it, so a rail click from Members to General moves the mark from
 * the Members row to the Settings row as well. Without that, the row marked "you are here" would be
 * the one the page was *opened* from rather than the one it now shows.
 */
function isOpen(route: WorkspaceRoute | undefined, target: NavTarget): boolean {
  if (target === "members") return route?.page === "settings" && route.section === "members";
  if (target === "settings") return route?.page === "settings" && route.section !== "members";
  return route?.page === target;
}

/** A second press closes, as before; a press on the *other* half of the settings page switches to it. */
function toggle(route: WorkspaceRoute | undefined, target: NavTarget): void {
  if (isOpen(route, target)) closeWorkspacePage();
  else if (target === "members") openWorkspacePage("settings", "members");
  /*
    Opened outright rather than toggled by page: a page-only comparison would read Settings pressed
    while Members is showing as "already open" and close the page it was asked to switch.
  */
  else openWorkspacePage(target);
}

const ROWS: { id: NavTarget; icon: LucideIcon; label: MessageKey }[] = [
  { id: "search", icon: Search, label: "workspace.nav.search" },
  { id: "plugins", icon: Puzzle, label: "workspace.nav.plugins" },
  { id: "settings", icon: Settings, label: "workspace.nav.settings" },
  { id: "members", icon: Users, label: "workspace.nav.members" },
  { id: "archived", icon: Archive, label: "workspace.nav.archived" },
];

/**
 * Are these four rows dead ends right now? (design 2026-09-06 §D6)
 *
 * True in a **local** context that is not connected. Every one of the four needs a connection to
 * answer — Search asks each reachable daemon, the Plugin Store reads a machine's roster, workspace
 * Settings and Members are relay surfaces — so with nothing on the other end all four open a page
 * that can say nothing. Offering them there is offering four ways to get lost while the one thing
 * that matters is on the home page behind them.
 *
 * # Why the connection and not the daemon probe
 *
 * The first cut read `useLocalDaemonControls().status`, which is *the app's own probe of a local
 * process* — and that is available only where there is a Tauri host to run `cadre daemon status`.
 * Served from a plain browser against a perfectly healthy daemon the probe never settles, so the
 * rows went inert over a working connection. `plugin-real-daemon.spec.ts` caught it by clicking
 * Plugin Store for five minutes.
 *
 * The connection is the honest signal anyway: it is precisely the thing these pages need, it is
 * true in every build, and it does not ask a second subsystem whether the first one is well.
 *
 * Scoped to the local context on purpose. A relay workspace's pages work whether or not *this* box
 * has an engine, and disabling them over a local daemon would be a refusal with no reason behind it.
 *
 * Exported so it can be tested as the predicate it is, and so a reader can find the one rule rather
 * than a condition inlined in JSX.
 */
export function navBlocked(contextKind: string | undefined, connection: ConnectionState): boolean {
  // Anything short of `connected` — including `reconnecting`, where a page opened now would ask a
  // socket that is not there and report emptiness as an answer.
  return contextKind === "local" && connection !== "connected";
}

export function WorkspaceNav() {
  const t = useT();
  const route = useWorkspaceRoute();
  const contextKind = useSessionState((s) => s.contexts.get(s.active.contextId)?.kind);
  const connection = useSessionState((s) => s.connection);
  const blocked = navBlocked(contextKind, connection);
  /*
    How many installed packages the registry has something newer for.

    Written by the Plugin Store, which is the only surface that knows *which machine's* roster the
    catalog was compared against -- so the badge appears once the Store has been opened and the
    daily check has run, and never on its own. That is deliberate: a nav row is not a place to
    start network requests from, and nothing in this product installs by itself.
  */
  const updates = useSessionState((s) => s.pluginUpdateCount);

  return (
    <nav aria-label={t("workspace.nav.regionAria")} className="grid gap-0.5 px-2 pb-2">
      {ROWS.map(({ id, icon: Icon, label }) => {
        const current = isOpen(route, id);
        return (
          <button
            key={id}
            type="button"
            aria-current={current ? "page" : undefined}
            /*
              `aria-disabled` and a guarded click, not the native `disabled` - the same choice
              `MachineNewChatButton` documents. A disabled button leaves the focus order, which makes
              the `title` explaining *why* reachable only by hover: unavailable to precisely the
              readers who cannot see the greyed ink.
            */
            {...(blocked ? { "aria-disabled": true } : {})}
            title={blocked ? t("workspace.nav.needsEngine") : undefined}
            className={cn(
              "flex items-center gap-2 rounded-md px-2 py-1 text-left text-sm",
              blocked ? "cursor-default opacity-50" : "hover:bg-accent",
              current && "bg-accent text-accent-foreground",
            )}
            onClick={() => {
              // `aria-disabled` stops nothing on its own.
              if (blocked) return;
              toggle(route, id);
              // Opening Search from here should leave the caret in the box, the same as the chord
              // does. `run: false` because an empty query is not a search - the page comes up ready
              // to type in, not reporting nothing found.
              if (id === "search" && !current) requestSearch({ query: "", run: false });
            }}
          >
            <Icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <span className="min-w-0 truncate">{t(label)}</span>
            {/*
              A count, not a dot: "3" says how much is waiting, and the label a screen reader hears
              says what the number is about -- a bare numeral beside "Plugin Store" reads as nothing
              at all without it.
            */}
            {id === "plugins" && updates > 0 ? (
              <span
                data-testid="plugin-update-badge"
                aria-label={t("workspace.pluginStore.catalogUpdatesAria", { count: updates })}
                className="ml-auto shrink-0 rounded-full bg-accent px-1.5 text-2xs font-medium text-foreground"
              >
                {updates}
              </span>
            ) : null}
          </button>
        );
      })}
    </nav>
  );
}
