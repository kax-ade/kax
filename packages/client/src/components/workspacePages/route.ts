/**
 * Which workspace page is open, as a module rather than a React context.
 *
 * # Why not a context
 *
 * The obvious home for "which page is open" is state in `AppShell` behind a provider, and it does
 * not work: `useKeybindings(keybindings)` is called at the top of `AppShell`, *above* the JSX that
 * would render the provider, so the one caller that most needs to open a page could not read it.
 * `PreviewEmpty` has the same problem from the other direction - it renders inside a workbench
 * pane, reached through a portal, and is not always mounted.
 *
 * A module-level slot serves all of them, and it is the shape this codebase already uses for
 * exactly this: `search/intent.ts` and `workbench/problems.ts`. The cost is a singleton, which is
 * correct here - there is one window and one page open in it.
 *
 * # One page, not a stack
 *
 * There is no history and no back. A page is a place the sidebar sends you, and the way back is
 * the chat list, which never left the screen. A stack would need a rule for what happens when the
 * workspace changes underneath it, for a cost nobody asked to pay.
 *
 * Machine settings used to be a page here too. It is a dialog of its own now (owner, 2026-10-20),
 * opened by {@link openMachineSettings} over whatever page is showing; see
 * `machine/machineSettingsDialogStore.ts`.
 *
 * # Why the route is a union
 *
 * `project` needs a project, `plugins` may prefer a machine, and the other pages carry neither. A
 * single interface with every field optional would let `{ page: "project" }` typecheck with nothing
 * to render and `{ page: "search", machineId }` typecheck with a field nothing reads. Discriminating
 * on `page` makes each of the host's branches narrow to a shape that has what it needs.
 */

import { useSyncExternalStore } from "react";
import type { Vendor } from "@cadre/protocol";
import type { MachineSettingsSection } from "../machine/sections.js";
import type { AddProjectTarget } from "../project/addProjectTarget.js";
import { openMachineSettingsDialog, type MachineSettingsRequest } from "../machine/machineSettingsDialogStore.js";

export type WorkspacePageId = "settings" | "home" | "newProject" | "project" | "importProjects";

/**
 * **Search, the Plugin Store and Archived are dialogs**, not pages (owner, 2026-10-28). They open over
 * whatever the editor area is showing - a conversation, home, a project panel - and closing one puts
 * the reader back exactly there, which a page in the one-page slot below could not do: opening Search
 * over a half-filled project panel used to throw the panel away.
 *
 * They keep a slot of their own beside the route, opened by the same {@link openWorkspacePage} and
 * {@link openPluginStore} their callers already used, so the chord, the nav rows and every "open the
 * store" button are unchanged. One at a time: opening one replaces another.
 */
export type WorkspaceDialogId = "search" | "plugins" | "archived";

/**
 * The page that is opened by name alone: workspace settings, reached from the machine switcher's
 * menu. The dialogs above are opened by name too, through the same function.
 *
 * `home` is excluded because it is not a destination
 * anybody navigates *to*. It is what a local workspace shows when nothing is open, opened by
 * `AppShell` rather than by a row, so a nav entry for it would be a button that means "stop looking
 * at what you are looking at". See {@link openLocalHome}.
 */
export type PlainWorkspacePageId = Exclude<WorkspacePageId, "home" | "newProject" | "project" | "importProjects">;

/**
 * A section of the workspace settings page, picked from the rail down its left side.
 *
 * `members` is one of them. The roster used to be a page of its own beside settings, with its own
 * nav row and its own title; it is a rail entry of the one page now, so "who is here" and "what is
 * this workspace" are one place with two rows rather than two places. The machine switcher's
 * **Workspace settings…** opens the page, and the roster is a rail click from there.
 */
export type WorkspaceSettingsSection = "general" | "invite" | "connection" | "machines" | "members";

/**
 * Which page of machine settings is open. Defined beside the section list it indexes, and
 * re-exported here because the route is where every caller already imports it from.
 */
export type { MachineSettingsSection } from "../machine/sections.js";

/** What every route carries, whichever page it names. */
interface RouteCommon {
  /**
   * Bumped on every open request.
   *
   * The page is not remounted when it is already the one on screen, so "open on Invite" pressed
   * twice - with a rail click away from Invite in between - would be honoured once: the section did
   * not change, so nothing would re-seed. The nonce is what makes the second press mean the same as
   * the first.
   */
  readonly nonce: number;
}

/**
 * What the machine settings dialog was opened with. Not a workspace route any more (owner,
 * 2026-10-20): machine settings is a dialog of its own, see `machine/machineSettingsDialogStore.ts`. The
 * `page` field stays optional so a request and the old route shape are one type.
 */
export interface MachineSettingsRoute extends Omit<MachineSettingsRequest, "nonce">, RouteCommon {
  readonly page?: "machine";
  readonly machineId: string;
  /**
   * What to call the machine in the page header.
   *
   * Carried rather than resolved from the roster, because the roster is not always the source: a
   * machine a session named but no roster entry covers (`machine-off-roster-session`) has a name on
   * its host group and nothing in `state.machines`. Every caller already holds the name it drew on
   * the row it was clicked from, so passing it costs nothing and works in the case a lookup does
   * not. The cost is a stale title if the machine is renamed while the page is open, which is a
   * trade a rename does not currently make anyway.
   */
  readonly machineName: string;
  readonly section: MachineSettingsSection;
  /** Which agent's page is open under Providers. Meaningless for the other sections. */
  readonly vendor?: Vendor;
}

/**
 * **New project**: the panel the `+` beside PROJECTS, the start pages and the local home page open.
 *
 * A page in the editor area rather than a dialog over it -- the surface a new chat gets, so creating
 * the thing a chat runs in looks like creating the chat. It carries the add target **as it was when
 * the panel was opened**: a relay tree can land while somebody is typing, and re-reading the target
 * then would re-point a half-typed create at another workspace (or unmount the panel when the
 * workspace went read-only). The nonce keys the panel, so a second press mounts a fresh one and a late
 * create from an abandoned panel has nothing left to close.
 */
export interface NewProjectRoute extends RouteCommon {
  readonly page: "newProject";
  readonly target: Extract<AddProjectTarget, { kind: "local" | "org" }>;
  /**
   * Folders to start the list with, each on the machine named (the panel's default machine when
   * none is). For a caller that already knows what the project is made of -- and for the scenarios,
   * which photograph the multi-folder state without typing it in.
   */
  readonly folders?: readonly { readonly machineId?: string; readonly path: string }[];
}

/** Which section of the edit-project panel is open. */
export type ProjectSettingsSection = "general" | "worktrees";

/**
 * **Edit project**: one project's name, folders and worktrees, as a page in the editor area.
 *
 * Addressed by the chat-list entry's key, never by a copy of the entry, so the panel draws the project
 * as it is now -- a rename, a folder added from another surface, a colleague's checkout landing in the
 * next `GET /org`. The name is carried only for the title bar, the same trade
 * {@link MachineSettingsRoute.machineName} makes.
 */
export interface ProjectSettingsRoute extends RouteCommon {
  readonly page: "project";
  readonly entryKey: string;
  readonly projectName: string;
  /**
   * The machine the panel calls "this machine": the sidebar's selected one when the panel was opened
   * from a heading. The project's folders there are listed first and can be added to and removed;
   * every other machine's are listed below them, so the whole footprint is on one screen.
   */
  readonly machineId?: string;
  readonly machineName?: string;
  readonly section: ProjectSettingsSection;
}

export type WorkspaceRoute =
  | NewProjectRoute
  | ProjectSettingsRoute
  | (RouteCommon & { readonly page: "home" })
  /*
    **Import projects**: the local folders sessions ran in, offered as projects -- the quick setup's
    import step, given a page of its own so it can be reached after setup. Opened from the local home
    page's Projects section; no nav row, because it is an action on this machine's folders rather
    than a place in the workspace.
  */
  | (RouteCommon & { readonly page: "importProjects" })
  | (RouteCommon & {
      readonly page: "settings";
      /**
       * Which rail entry is selected. `undefined` means the first one the context offers.
       *
       * Written by the caller that opens the page, and *also* by the page's own rail through
       * {@link selectWorkspaceSettingsSection}, so the route records where the reader is rather than
       * only where they arrived. Nothing in the sidebar reads it: the page is opened from the machine
       * switcher's menu, not a nav row - so this is the honest state of the page, not a nav input.
       */
      readonly section?: WorkspaceSettingsSection;
    });

/** The dialog open over the editor area, if any. See {@link WorkspaceDialogId}. */
export type WorkspaceDialog =
  | (RouteCommon & { readonly page: "search" })
  | (RouteCommon & { readonly page: "plugins"; readonly machineId?: string })
  /*
    The archive, scoped to nothing. It lists what the *selected machine* has filed, which the dialog
    reads from the store like the chat list does -- a machine here would let it outlive the
    switcher's answer and show one box's archive under another's name.
  */
  | (RouteCommon & { readonly page: "archived" });

let route: WorkspaceRoute | undefined;
let dialog: WorkspaceDialog | undefined;
let nonce = 0;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of [...listeners]) listener();
}

/**
 * Show a page in the editor area. Replaces whatever was open.
 *
 * A fresh object every time, never a mutated one: `useSyncExternalStore` compares snapshots by
 * identity, so an in-place edit would leave every subscriber rendering the previous page.
 *
 * **Overloaded so that only Settings can be given a section.** A single `(id, section?)` signature
 * accepts `openWorkspacePage("search", "machines")`, which the body then silently discards -- and
 * silently discarding an argument is how a caller comes to believe it did something. The route union
 * already says only `settings` carries a section; these two lines are it saying the same thing at
 * the door rather than only in the store.
 *
 * The second overload takes the **whole** union rather than the two pages that are not Settings,
 * which looks redundant beside the first and is not: `WorkspaceNav` forwards an id it only
 * knows as a union of plain pages, and against `"settings" | Exclude<…, "settings">` neither
 * overload matches a union argument. Sectionless-anything plus sectioned-Settings covers every real
 * call and still rejects a section on the others, which is the whole of what this is for.
 */
export function openWorkspacePage(id: "settings", section?: WorkspaceSettingsSection): void;
export function openWorkspacePage(id: PlainWorkspacePageId | WorkspaceDialogId): void;
export function openWorkspacePage(id: PlainWorkspacePageId | WorkspaceDialogId, section?: WorkspaceSettingsSection): void {
  nonce += 1;
  // A dialog leaves the page under it where it was; see `WorkspaceDialogId`.
  if (id !== "settings") dialog = { page: id, nonce };
  else route = { page: id, ...(section === undefined ? {} : { section }), nonce };
  emit();
}

/**
 * Record the section the settings page's rail moved to, without asking the page to move.
 *
 * Not {@link openWorkspacePage}: that bumps the nonce, and the nonce is how the page tells a
 * *caller's* request from its own echo - a bump here would read as somebody asking to land on the
 * section the reader just clicked, which is harmless today and a loop the day the page reacts to
 * anything else. Same nonce, new object (`useSyncExternalStore` compares by identity).
 *
 * It kept the sidebar's mark honest while Settings and Members were two rows; no row marks this
 * page now, so what this buys is a route that says which section is showing rather than only where
 * the reader came in.
 *
 * A no-op unless the settings page is the one open, so a page rendered on its own (the scenario
 * registry, the unit suites) cannot conjure a route into existence by being clicked.
 */
export function selectWorkspaceSettingsSection(section: WorkspaceSettingsSection): void {
  if (route?.page !== "settings" || route.section === section) return;
  route = { ...route, section };
  emit();
}

/** Open the workspace Plugin Store, optionally preferring the machine of the session that led here. */
export function openPluginStore(machineId?: string): void {
  nonce += 1;
  dialog = { page: "plugins", ...(machineId === undefined ? {} : { machineId }), nonce };
  emit();
}

/**
 * Show one machine's settings, in the Machine settings dialog (owner, 2026-10-20). Kept here, with
 * the signature it had as a page, so its callers did not change; `AppShell` keeps one dialog open.
 *
 * `section` is required rather than defaulted here, so that every call site says where it lands and
 * a reader of the call site can see it. The rail passes the machine straight back through with a new
 * section, which is what makes the rail's position route state rather than a second copy of it.
 */
export function openMachineSettings(options: {
  machineId: string;
  machineName: string;
  section: MachineSettingsSection;
  vendor?: Vendor;
}): void {
  // The machine settings dialog (owner, 2026-10-20), not a page: the editor area keeps whatever it
  // was showing underneath. `AppShell` closes App settings when this opens, so one dialog is open.
  openMachineSettingsDialog(options);
}

/**
 * The control a project panel was opened from, so closing it can put the keyboard back there.
 *
 * The two project panels replaced dialogs, and a dialog returns focus to its opener -- the `+` beside
 * PROJECTS, the heading a menu or card belonged to. Read here, at the moment of opening, because by
 * the time the page's own effects run an `autoFocus` field inside it has already taken the caret. A
 * press from *inside* a page (the rail changing section) keeps the opener it had.
 */
let opener: HTMLElement | undefined;
/**
 * An opener that was *inside another page* -- home's or the start page's Create project. Opening the
 * panel replaces that page, so the element itself is gone by the time the panel closes; what can be
 * found again is the page it was on and the control's accessible name, once the page is back.
 */
let openerInPage: { page: WorkspacePageId; label: string } | undefined;

function rememberOpener(): void {
  if (typeof document === "undefined") return;
  const active = document.activeElement;
  if (active instanceof HTMLElement && active.closest("[data-cadre-workspace-page]") !== null) {
    // A press inside a project panel (its rail) keeps the opener the panel already had.
    if (route?.page === "newProject" || route?.page === "project" || route?.page === "importProjects") return;
    // Its accessible name: the label when it has one, else its text -- what a reader would call it.
    const label = active.getAttribute("aria-label") ?? (active.textContent?.trim() || null);
    opener = undefined;
    openerInPage = route !== undefined && label !== null ? { page: route.page, label } : undefined;
    return;
  }
  openerInPage = undefined;
  opener = active instanceof HTMLElement && active !== document.body ? active : undefined;
}

/** The opener {@link rememberOpener} recorded, once: a second close has nothing to return to. */
export function takeProjectPanelOpener(): { element?: HTMLElement; inPage?: { page: WorkspacePageId; label: string } } {
  const held = { ...(opener === undefined ? {} : { element: opener }), ...(openerInPage === undefined ? {} : { inPage: openerInPage }) };
  opener = undefined;
  openerInPage = undefined;
  return held;
}

/** Open the new-project panel for `target`, replacing whatever page was open. */
export function openNewProject(target: NewProjectRoute["target"], folders?: NewProjectRoute["folders"]): void {
  rememberOpener();
  nonce += 1;
  route = { page: "newProject", target, ...(folders === undefined ? {} : { folders }), nonce };
  emit();
}

/**
 * Open the edit-project panel. `section` defaults to General; the rail passes it back through with a
 * new section, which -- as on the machine page -- makes the rail's position route state.
 */
export function openProjectSettings(options: {
  entryKey: string;
  projectName: string;
  machineId?: string;
  machineName?: string;
  section?: ProjectSettingsSection;
}): void {
  rememberOpener();
  nonce += 1;
  const { entryKey, projectName, machineId, machineName, section = "general" } = options;
  route = {
    page: "project",
    entryKey,
    projectName,
    ...(machineId === undefined ? {} : { machineId }),
    ...(machineName === undefined ? {} : { machineName }),
    section,
    nonce,
  };
  emit();
}

/**
 * Close the page only if it is still the one `nonce` named.
 *
 * For a panel that finishes asynchronously: a create that settles after the reader has moved on to
 * another page must not close *that* page on its way out.
 */
export function closeWorkspacePageIf(expected: number): void {
  if (route?.nonce !== expected) return;
  route = undefined;
  emit();
}

/**
 * Put the editor area back: no page, and no dialog over it. A no-op when nothing is open, so callers
 * need no guard. The dialog goes too because the callers mean "the reader is going to a
 * conversation" - a search hit, an archived chat, a notification - and a dialog left up would cover it.
 */
export function closeWorkspacePage(): void {
  if (route === undefined && dialog === undefined) return;
  route = undefined;
  dialog = undefined;
  emit();
}

/** Close the dialog alone, leaving the page under it. A no-op when none is open. */
export function closeWorkspaceDialog(): void {
  if (dialog === undefined) return;
  dialog = undefined;
  emit();
}

/**
 * Show the local workspace's home page (design 2026-09-06 §4.1).
 *
 * Its own function rather than an id passed to {@link openWorkspacePage}, and **idempotent** rather
 * than nonce-bumping, which is the difference that matters: every other page is opened by a person
 * pressing something, so a second press is a second request and the nonce is what carries it. This
 * one is opened by a *condition* -- a local context with no session and no page -- which is
 * re-evaluated on every render of the effect that watches it. Bumping the nonce there would hand
 * `useSyncExternalStore` a new object on every pass and re-render every subscriber for ever.
 *
 * So a home route that is already open is left exactly as it is, and the function answers whether it
 * did anything only in the sense that the store is unchanged.
 */
/** Open the import-projects page. See the `importProjects` arm of {@link WorkspaceRoute}. */
export function openImportProjects(): void {
  rememberOpener();
  nonce += 1;
  route = { page: "importProjects", nonce };
  emit();
}

export function openLocalHome(): void {
  if (route?.page === "home") return;
  nonce += 1;
  route = { page: "home", nonce };
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const snapshot = (): WorkspaceRoute | undefined => route;

/**
 * The open page and where in it, or `undefined`.
 *
 * `getServerSnapshot` is the same function as `getSnapshot`, which is right rather than lazy: the
 * value is a plain module variable that starts `undefined` in every environment, so there is no
 * server/client divergence for the third argument to reconcile.
 */
export function useWorkspaceRoute(): WorkspaceRoute | undefined {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

const dialogSnapshot = (): WorkspaceDialog | undefined => dialog;

/** The open dialog, or `undefined`. See {@link WorkspaceDialogId}. */
export function useWorkspaceDialog(): WorkspaceDialog | undefined {
  return useSyncExternalStore(subscribe, dialogSnapshot, dialogSnapshot);
}

/** The open dialog, read outside React. */
export function getWorkspaceDialog(): WorkspaceDialog | undefined {
  return dialog;
}

/** Just which page, for the nav rows that only need to know which one to mark. */
export function useWorkspacePage(): WorkspacePageId | undefined {
  return useWorkspaceRoute()?.page;
}

/**
 * The open route, read outside React.
 *
 * For the callers that *cause* a page to open and want to assert that they did, without standing up
 * `WorkspacePageHost` and everything the page renders underneath it. `MachineSection`'s suite is
 * about a row in the sidebar; making it mount a settings page to prove the row asked for one would
 * be testing the page from the wrong file.
 */
export function getWorkspaceRoute(): WorkspaceRoute | undefined {
  return route;
}

/** Test hook: drop the open page so one case cannot leak into the next. */
export function resetWorkspacePage(): void {
  route = undefined;
  dialog = undefined;
  opener = undefined;
  openerInPage = undefined;
  nonce = 0;
  emit();
}
