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
 * `machine` bends that once, and only once: it is the single page reachable *from another page*
 * (workspace settings > Machines > permissions), so it carries a `returnTo` naming the anchor to go
 * back to. One optional field, not a history - see {@link MachineSettingsRoute.returnTo}.
 *
 * # Why the route is a union
 *
 * `machine` needs a machine, `plugins` may prefer one, and the other pages carry neither. A single
 * interface with every field optional would let `{ page: "machine" }` typecheck with nothing to render and
 * `{ page: "search", machineId }` typecheck with a field nothing reads. Discriminating on `page`
 * makes the host's `route.page === "machine"` branch narrow to a shape that has the id, so the page
 * component takes the route itself rather than six props unpacked from it.
 */

import { useSyncExternalStore } from "react";
import type { Vendor } from "@cadre/protocol";

export type WorkspacePageId = "search" | "plugins" | "settings" | "members" | "machine" | "home";

/**
 * The four that are opened by name alone, which is every page the workspace nav lists.
 *
 * `home` is excluded along with `machine`, and for the mirror-image reason: it is not a destination
 * anybody navigates *to*. It is what a local workspace shows when nothing is open, opened by
 * `AppShell` rather than by a row, so a nav entry for it would be a button that means "stop looking
 * at what you are looking at". See {@link openLocalHome}.
 */
export type PlainWorkspacePageId = Exclude<WorkspacePageId, "machine" | "home">;

/** A heading on the settings page a caller can ask to be scrolled to. */
export type WorkspaceSettingsAnchor = "general" | "invite" | "connection" | "machines";

/**
 * Which page of machine settings is open.
 *
 * `view` is the machine's own session-list order and horizon. It is here rather than only on the
 * row's context menu because the `...` that used to open that menu is gone: the menu is a
 * mouse-and-keyboard accelerator now, and this is the route a touch reader has to it.
 *
 * There is no `folders` any more: the machine's folders are part of `general` (design 2026-09-02),
 * which is where every caller that used to land on them lands now. Deleted rather than aliased,
 * because the route lives in memory and nothing persisted could still name the old value.
 */
export type MachineSettingsSection = "general" | "permissions" | "providers" | "view";

/** What every route carries, whichever page it names. */
interface RouteCommon {
  /**
   * Bumped on every open request.
   *
   * The page is not remounted when it is already the one on screen, so "scroll to Invite" pressed
   * twice would be honoured once - the anchor did not change, and an effect keyed on it would not
   * re-run. The nonce is what makes the second press mean the same as the first.
   */
  readonly nonce: number;
}

export interface MachineSettingsRoute extends RouteCommon {
  readonly page: "machine";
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
  /**
   * The settings-page anchor to offer a way back to, for the one caller that opens this from
   * another page. Absent for every other route in, where the way back is the chat underneath.
   */
  readonly returnTo?: WorkspaceSettingsAnchor;
}

export type WorkspaceRoute =
  | (RouteCommon & { readonly page: "home" })
  | (RouteCommon & { readonly page: "search" })
  | (RouteCommon & { readonly page: "plugins"; readonly machineId?: string })
  | (RouteCommon & { readonly page: "members" })
  | (RouteCommon & {
      readonly page: "settings";
      /** Where to land on the settings page. `undefined` means the top. */
      readonly anchor?: WorkspaceSettingsAnchor;
    })
  | MachineSettingsRoute;

let route: WorkspaceRoute | undefined;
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
 * **Overloaded so that only Settings can be given an anchor.** A single `(id, anchor?)` signature
 * accepts `openWorkspacePage("search", "machines")`, which the body then silently discards -- and
 * silently discarding an argument is how a caller comes to believe it did something. The route union
 * already says only `settings` carries an anchor; these two lines are it saying the same thing at
 * the door rather than only in the store.
 *
 * The second overload takes the **whole** union rather than the two pages that are not Settings,
 * which looks redundant beside the first and is not: `toggleWorkspacePage` forwards an id it only
 * knows as a `PlainWorkspacePageId`, and against `"settings" | Exclude<…, "settings">` neither
 * overload matches a union argument. Anchorless-anything plus anchored-Settings covers every real
 * call and still rejects an anchor on the other two, which is the whole of what this is for.
 */
export function openWorkspacePage(id: "settings", anchor?: WorkspaceSettingsAnchor): void;
export function openWorkspacePage(id: PlainWorkspacePageId): void;
export function openWorkspacePage(id: PlainWorkspacePageId, anchor?: WorkspaceSettingsAnchor): void {
  nonce += 1;
  route =
    id === "settings"
      ? { page: id, ...(anchor === undefined ? {} : { anchor }), nonce }
      : { page: id, nonce };
  emit();
}

/** Open the workspace Plugin Store, optionally preferring the machine of the session that led here. */
export function openPluginStore(machineId?: string): void {
  nonce += 1;
  route = { page: "plugins", ...(machineId === undefined ? {} : { machineId }), nonce };
  emit();
}

/**
 * Show one machine's settings. The only way to build a `machine` route, and the reason it is not
 * {@link openWorkspacePage} with more arguments: three of these fields are required and none of them
 * mean anything on the other pages.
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
  returnTo?: WorkspaceSettingsAnchor;
}): void {
  nonce += 1;
  const { machineId, machineName, section, vendor, returnTo } = options;
  route = {
    page: "machine",
    machineId,
    machineName,
    section,
    ...(vendor === undefined ? {} : { vendor }),
    ...(returnTo === undefined ? {} : { returnTo }),
    nonce,
  };
  emit();
}

/** Put the editor area back. A no-op when nothing is open, so callers need no guard. */
export function closeWorkspacePage(): void {
  if (route === undefined) return;
  route = undefined;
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
export function openLocalHome(): void {
  if (route?.page === "home") return;
  nonce += 1;
  route = { page: "home", nonce };
  emit();
}

/** Open it, or close it if it is already the one on screen - what a nav row's second press means. */
export function toggleWorkspacePage(id: PlainWorkspacePageId): void {
  if (route?.page === id) closeWorkspacePage();
  else openWorkspacePage(id);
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
  nonce = 0;
  emit();
}
