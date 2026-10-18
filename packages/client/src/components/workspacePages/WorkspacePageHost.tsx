/**
 * The frame a workspace page renders in: an overlay over the editor area.
 *
 * # Why an overlay and not a workbench editor
 *
 * `buddyLayout.workbench.ts`'s `roleOf` files any editor input without a `sessionId` under
 * `reference`, which is the *right split column* - beside the chat rather than where the chat was.
 * That is where the first attempt at a search pane landed, and it is the wrong shape for a settings
 * page. An overlay puts the page where the conversation is, which is what was asked for, and it has
 * two siblings in `AppShell` already (`RelayAuthRequired`, `DaemonUnavailable`).
 *
 * It is mounted *before* those two so they paint on top of it: a page you cannot use because the
 * relay is unreachable must not hide the notice that says so.
 *
 * The chat underneath is never unmounted, so going back to it costs nothing and keeps its scroll.
 *
 * # Close, not back
 *
 * The editor area is not a window manager: it shows the one thing you opened, and closing puts back
 * whatever was underneath - which is somewhere rather than nowhere, and is usually the conversation.
 * The chrome says that the way the session panel beside it does: an `x` on the **right**, where a
 * tab's own close sits (#975), and no `<` on the left.
 *
 * It said the opposite once - a `<` on the left and no `x`, on the reading that "back" named a
 * destination where "close" pretended at a window. What settled it is that the destination is not a
 * place the page came *from*: every workspace page is opened from the sidebar with the chat still
 * underneath, so `<` and `x` were always the same gesture. The shared panel chrome is the stronger
 * signal, and a reader who has just closed a chat tab reads `x` on the right without being taught.
 *
 * Three ways back, and the third is the interesting one:
 *
 * - the close button,
 * - `Escape`, which is the same gesture on the keyboard and therefore the *same* handler - not a
 *   second one that happens to agree today,
 * - **the active session changing.** One rule covering every route into a conversation - a chat-list
 *   row, a search hit, a restored session - rather than a close call at each of those call sites,
 *   which is a list that would go out of date the first time a fourth route was added.
 *
 * What close *reveals* is whatever is underneath, which is not always a conversation - see
 * {@link closeOf}, which names it in the label. It is no longer a step back *up* to a page the reader
 * came through: the machine page opened from the Machines section used to carry a `returnTo` and send
 * its `<` there, and with one gesture for every page that field is gone.
 */

import { useEffect, useRef } from "react";
import { X } from "lucide-react";
import { useT, type MessageKey } from "../../i18n/index.js";
import { useSessionState } from "../../react/context.js";
import {
  closeWorkspacePage,
  takeProjectPanelOpener,
  useWorkspaceRoute,
  type PlainWorkspacePageId,
  type WorkspaceRoute,
} from "./route.js";
import { LocalHomePage } from "./LocalHomePage.js";
import { WorkspaceHomePage } from "./WorkspaceHomePage.js";
import { MachineSettingsPage } from "./MachineSettingsPage.js";
import { ArchivedPage } from "./ArchivedPage.js";
import { ImportProjectsPage } from "./ImportProjectsPage.js";
import { PluginStorePage } from "./PluginStorePage.js";
import { SearchPage } from "./SearchPage.js";
import { WorkspaceSettingsPage } from "./WorkspaceSettingsPage.js";
import { NewProjectPage } from "../project/NewProjectPage.js";
import { ProjectSettingsPage } from "../project/ProjectSettingsPage.js";
import { FOCUS_RING } from "../ui/focus.js";
import { HIT_TARGET_24 } from "../ui/hit-target.js";

const TITLES: Record<PlainWorkspacePageId | "home", MessageKey> = {
  home: "workspace.page.homeTitle",
  search: "workspace.page.searchTitle",
  plugins: "workspace.page.pluginsTitle",
  settings: "workspace.page.settingsTitle",
  archived: "workspace.page.archivedTitle",
};

export function WorkspacePageHost({
  fetchImpl,
  onOpenSettings,
  underneath: underneathProp,
}: {
  fetchImpl?: typeof fetch;
  /**
   * What closing a page will reveal, from `AppShell`, which is what decides it: a conversation or a
   * draft, a content editor (a file, a plugin tab), or -- with none of those -- home again. Without
   * it the host infers from the store alone, which cannot see editors.
   */
  underneath?: "conversation" | "editor" | "home";
  /**
   * Home's app-settings link opens General. The machine page and the plugin
   * store used to take it too, to send *this box's* Node.js and name to the dialog; every machine's
   * settings are on the machine's own page now (design 2026-09-07), so neither needs a way there.
   *
   * A prop rather than the module slot `route.ts` uses, because the reason that slot exists does not
   * apply: this host is rendered by `AppShell` in ordinary JSX, so the handler can simply be handed
   * down. The slot is for callers that have no parent to take it from.
   */
  onOpenSettings?: (section: "machine") => void;
}) {
  const t = useT();
  const route = useWorkspaceRoute();
  const setupActive = useSessionState((s) => s.quickSetupActive);
  const activeSessionId = useSessionState((s) => s.activeSessionId);
  const activeDraftMachineId = useSessionState((s) => s.activeDraftMachineId);
  /** Home is the local machine's page in the local workspace and the start page elsewhere (#944). */
  const local = useSessionState((s) => s.contexts.get(s.active.contextId)?.kind === "local");

  /*
   * Close when the user goes to a conversation - and *only* then.
   *
   * Compared against a remembered value rather than skipped with a `hasRun` flag, because the app
   * mounts under `React.StrictMode` (`main.tsx`), which sets an effect up, tears it down and sets it
   * up again while refs survive the rehearsal. A boolean guard is already spent by the second setup,
   * so the close path would run on a page nobody navigated away from - a page opened before this
   * mounted, which the module-level route makes reachable. Development only, and therefore easy to
   * ship. `SearchBar.tsx:181` documents the same trap.
   *
   * The ref is seeded with the id at mount, so opening a page while a session is already active is
   * not read as a change. It is updated even when nothing is open - and updated on *every* change,
   * including the ones that do not close - which is what keeps a session switch made before the page
   * opened from being reported to it afterwards.
   *
   * Only an id that is *defined* closes it. Going to `undefined` is leaving a conversation, not
   * arriving at one: ending a session, or a store reset, puts the user on the empty editor, which is
   * precisely where a page belongs. Closing there would take away the page they were reading for a
   * reason they could not name.
   */
  const lastSession = useRef(activeSessionId);
  useEffect(() => {
    const previous = lastSession.current;
    lastSession.current = activeSessionId;
    if (activeSessionId === undefined || activeSessionId === previous) return;
    closeWorkspacePage();
  }, [activeSessionId]);

  /*
   * Move the caret into the page when one opens, so the keyboard follows the eye. Without it the
   * focus stays on the sidebar row that was pressed: the first Tab starts back in the sidebar, and
   * Escape works only by the accident of the listener being on the window.
   *
   * Search is excluded, and the exclusion is load-bearing: `SearchPage`'s box asks for the caret in
   * its own effect, and a child's effects run before its parent's, so focusing the region here would
   * take the caret straight back off the box that was just given it.
   */
  const region = useRef<HTMLDivElement>(null);
  const page = route?.page;
  const routeNonce = route?.nonce;
  /** The opener a closing project panel just gave the keyboard back to. See the effect below. */
  const restored = useRef<HTMLElement | undefined>(undefined);
  /** An opener that was on a page the panel replaced, to be found again once that page is back. */
  const returnInPage = useRef<{ page: string; label: string } | undefined>(undefined);
  useEffect(() => {
    if (page === undefined || page === "search") return;
    const wanted = returnInPage.current;
    returnInPage.current = undefined;
    const find = (label: string) =>
      [...(region.current?.querySelectorAll<HTMLElement>("button, a[href], [role='button']") ?? [])]
        .find((element) => (element.getAttribute("aria-label") ?? element.textContent?.trim()) === label);
    if (wanted !== undefined && wanted.page === page) {
      const target = find(wanted.label);
      if (target !== undefined) {
        target.focus();
        return;
      }
      /*
        Not drawn yet: the local home page renders its steps once the machine's providers have been
        read. Looked for again for a short while, and only taken while nobody has put the caret
        anywhere else -- the region itself, where the line below leaves it, counts as nowhere.
      */
      let frames = 0;
      let handle = 0;
      const retry = () => {
        const active = document.activeElement;
        if (active !== region.current && active !== document.body) return;
        const late = find(wanted.label);
        if (late !== undefined) {
          late.focus();
          return;
        }
        frames += 1;
        if (frames < 120) handle = requestAnimationFrame(retry);
      };
      region.current?.focus?.();
      handle = requestAnimationFrame(retry);
      return () => cancelAnimationFrame(handle);
    }
    /*
      Home is opened by a *condition* -- the editor area emptied -- so it reappears the moment a project
      panel closes in a local workspace with nothing else open. Pulling the caret into it then would
      undo the hand-back to the `+` that the close just made.
    */
    const handedBack = restored.current;
    restored.current = undefined;
    if (page === "home" && handedBack !== undefined && document.activeElement === handedBack) return;
    /*
      A page whose own control already took the caret on mount (an `autoFocus` field) keeps it: a
      child's commit runs before this effect, so focusing the region here would take the caret back
      off the field that was just given it -- the reason Search is excluded above.
    */
    if (region.current?.contains(document.activeElement) && document.activeElement !== region.current) return;
    region.current?.focus?.();
  }, [page, routeNonce]);
  /*
    Closing a **project panel** puts the keyboard back on the control that opened it, as the dialogs
    those panels replaced did (`takeProjectPanelOpener`). Only when the close left the caret nowhere: a
    reader who clicked somewhere else on the way out put it where they wanted it.
  */
  const lastPage = useRef(page);
  useEffect(() => {
    const previous = lastPage.current;
    lastPage.current = page;
    // Import projects too: it is opened from home's own button, and closing it should land back there.
    const panels: readonly (string | undefined)[] = ["newProject", "project", "importProjects"];
    if (previous === page || !panels.includes(previous)) return;
    if (panels.includes(page)) return;
    const { element: held, inPage } = takeProjectPanelOpener();
    const active = document.activeElement;
    const nowhere = active === null || active === document.body;
    // Opened from a page the panel replaced: that page comes back (home reappears by itself), and the
    // control is found again in it by the effect above.
    if (inPage !== undefined && nowhere) returnInPage.current = inPage;
    if (page !== undefined || held === undefined || !held.isConnected) return;
    if (nowhere) {
      held.focus();
      restored.current = held;
    }
  }, [page]);

  useEffect(() => {
    if (!route) return;
    // Bound to a local, not read off `route` inside the listener: the guard above narrows the value
    // and not the closed-over variable, and the effect is keyed on `route` anyway, so a fresh
    // listener is installed for every route this could have read.
    const open = route;
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key !== "Escape") return;
      /*
       * Not `preventDefault`: Escape is also how the query box clears itself and how a completion
       * list closes, and this listener is on the window, so swallowing the key would make one press
       * do two things - closing the page out from under someone who meant to close a dropdown.
       * `defaultPrevented` is the signal a nearer handler has already claimed it.
       */
      if (event.defaultPrevented) return;
      goBack(open);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [route]);

  if (!route || setupActive) return null;
  const title = route.page === "home" && !local ? t("workspace.page.startTitle") : titleOf(route, t);
  const revealed =
    underneathProp ?? (activeSessionId !== undefined || activeDraftMachineId !== undefined ? "conversation" : "home");
  const underneath: Underneath = revealed === "home" ? (local ? "home" : "start") : revealed;
  const close = closeOf(route, underneath);

  return (
    <div
      ref={region}
      role="region"
      aria-label={title}
      // Focusable but not tabbable: the page is a destination for the focus move above, never a stop
      // on the way through.
      tabIndex={-1}
      // A stable handle for the scenario driver and the e2e specs, which need to wait for *a* page
      // rather than for one page's translated title.
      data-cadre-workspace-page={route.page}
      className="surface-pop absolute inset-0 z-10 flex flex-col overflow-hidden rounded-lg bg-card"
    >
      {/* `border-divider`, not `border-border`: the rule under the header is a seam, and the
          opaque border token is calibrated to be the visible edge of an input. See `styles.css`. */}
      <div className="flex shrink-0 items-center gap-2 border-b border-divider px-3 py-2">
        <h1 className="min-w-0 flex-1 truncate text-sm font-medium">{title}</h1>
        {/*
          Last in the row, where a tab's own close sits (#975) and where the session panel beside
          this one draws its `x` - the format the instruction asked these pages to match.

          The label names what closing *reveals*, which is the conversation, because a bare `x`
          cannot say it and the page under it is the thing a reader wants back.

          **Absent on home**, which is the one page with nowhere underneath it: a local workspace with
          no session open has home *as* its empty editor, so dismissing it would land on a blank pane
          and the effect that opens it would put it straight back. An `x` that visibly does nothing is
          worse than no `x`. See {@link closeOf}.
        */}
        {close === null ? null : (
          <button
            type="button"
            data-testid="workspace-page-close"
            aria-label={t(close.labelKey)}
            className={`shrink-0 rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground ${HIT_TARGET_24} ${FOCUS_RING}`}
            onClick={close.go}
          >
            <X className="h-4 w-4" aria-hidden />
          </button>
        )}
      </div>
      {/* `min-h-0` so the body, not the column, is what scrolls - without it a long roster grows
          the flex item and pushes the header off the top of the panel. */}
      <div className="min-h-0 flex-1 overflow-hidden">
        {route.page === "home" && local && !setupActive ? <LocalHomePage onOpenSettings={onOpenSettings} /> : null}
        {route.page === "home" && !local ? <WorkspaceHomePage /> : null}
        {route.page === "search" ? <SearchPage /> : null}
        {route.page === "plugins" ? <PluginStorePage preferredMachineId={route.machineId} /> : null}
        {route.page === "settings" ? (
          <WorkspaceSettingsPage section={route.section} nonce={route.nonce} fetchImpl={fetchImpl} />
        ) : null}
        {route.page === "archived" ? <ArchivedPage /> : null}
        {route.page === "importProjects" ? <ImportProjectsPage /> : null}
        {/*
          Keyed on the machine and *only* the machine. Opening a second machine's settings must not
          inherit the first's rail position, so the id remounts. The section and the vendor must not,
          because `ProvidersSection` fires `machine.providers.read` on mount and the rail moves
          between three agent pages inside one group -- keying on either would ask the machine again
          on every rail click, which is the regression its "asks the machine once" test fences.
        */}
        {/* Keyed on the opening: a second press of `+` is a fresh form, and a create still in flight
            from an abandoned one has nothing left to close. */}
        {route.page === "newProject" ? <NewProjectPage key={route.nonce} route={route} /> : null}
        {/* Keyed on the project, not the nonce: the rail re-opens the route to change section, and a
            remount there would throw away a half-typed name. */}
        {route.page === "project" ? <ProjectSettingsPage key={route.entryKey} route={route} /> : null}
        {route.page === "machine" ? (
          <MachineSettingsPage key={route.machineId} route={route} fetchImpl={fetchImpl} />
        ) : null}
      </div>
    </div>
  );
}

/**
 * What the header calls the open page.
 *
 * A function rather than one more entry in {@link TITLES}, because the machine page is the first
 * title that has to interpolate: three fixed strings and one sentence naming a machine do not fit in
 * a `Record` of message keys, and giving the machine page a fixed title would take the machine's
 * name off the only chrome that is always visible while its sections scroll.
 */
function titleOf(route: WorkspaceRoute, t: ReturnType<typeof useT>): string {
  if (route.page === "machine") return t("machine.settings.pageTitle", { machine: route.machineName });
  if (route.page === "project") return t("project.panel.editTitle", { name: route.projectName });
  if (route.page === "newProject") return t("project.panel.newTitle");
  if (route.page === "importProjects") return t("workspace.page.importProjectsTitle");
  return t(TITLES[route.page]);
}

/**
 * The close control: what it is called, and what pressing it does.
 *
 * There is one destination, so there is one pair. A machine page opened from the Machines section of
 * the workspace settings page used to answer "up to workspace settings" and go there; it carries no
 * `returnTo` any more and its `x` puts the conversation back like every other page's, which is what
 * the reader asked for by choosing one shared panel format.
 *
 * A pair rather than two functions, so the label and the action cannot disagree: an `x` that says
 * "close" and lands somewhere the reader did not expect is worse than either.
 */
/**
 * What dismissing a workspace page reveals, from the facts `AppShell` holds.
 *
 * A focused file or plugin tab comes first: focusing one leaves `activeSessionId` where it was (it is
 * what reopens the chat when that tab closes) and clears `sessionEditorActive`, so a remembered
 * session is not what is on screen. Then a conversation or draft; then any content editor, which
 * keeps home away (`keepsHomeAway`); and with none of those, home again.
 */
export function pageUnderneathOf(facts: {
  sessionOpen: boolean;
  draftOpen: boolean;
  editorOpen: boolean;
  sessionEditorActive: boolean | undefined;
}): "conversation" | "editor" | "home" {
  if (facts.editorOpen && facts.sessionEditorActive === false) return "editor";
  if (facts.sessionOpen || facts.draftOpen) return "conversation";
  return facts.editorOpen ? "editor" : "home";
}

/**
 * What closing a page reveals, for the label to name. With no conversation, draft or content editor
 * open, `AppShell` puts the home page back -- "This machine" in a local workspace, "Start" in a shared
 * one -- so an `x` that said "close" over a conversation that is not open would name the wrong thing.
 * The label says what comes back, which is the one fact the reader needs from a control they are
 * about to press.
 */
type Underneath = "conversation" | "editor" | "home" | "start";

function closeOf(route: WorkspaceRoute, underneath: Underneath = "conversation"): { labelKey: MessageKey; go: () => void } | null {
  // Home has nowhere to go back *to*: it is the empty editor for a local workspace, so closing it
  // reveals nothing and `AppShell` reopens it on the next render. `null` rather than a no-op handler,
  // so the header can leave the control out entirely instead of drawing a dead one.
  if (route.page === "home") return null;
  const labelKey: MessageKey =
    underneath === "home"
      ? "workspace.page.closeToHomeAria"
      : underneath === "start"
        ? "workspace.page.closeToStartAria"
        : underneath === "editor"
          ? "workspace.page.closeToEditorAria"
          : "workspace.page.closeAria";
  return { labelKey, go: () => closeWorkspacePage() };
}

/** The close gesture itself, for the keyboard route in. A page with no close ignores Escape. */
function goBack(route: WorkspaceRoute): void {
  closeOf(route)?.go();
}
