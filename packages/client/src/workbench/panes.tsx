/**
 * Session panels as VS Code editor panes.
 *
 * Sessions used to be dockview panels; the views-mode cutover replaces the whole
 * editor area with VS Code's, so a session has to become an `EditorInput` + an
 * `EditorPane` like any other editor. Files are Monaco; sessions are React,
 * rendered through a portal into the pane's own DOM.
 *
 * ## Why `InjectedEditorPane` and not `SimpleEditorPane`
 *
 * `SimpleEditorPane` wraps whatever you return in a `DomScrollableElement` and
 * installs its own `ResizeObserver`. That is wrong for a transcript that owns its
 * own scrolling: you get two scroll containers, the outer one sized to the inner
 * one's full height, and the auto-scroll-to-bottom behaviour scrolls a viewport
 * nobody is looking at.
 *
 * ## The lifecycle, which is the actual hard part
 *
 * `createEditor` runs **once per pane**, but the workbench *reuses* panes:
 *
 * - `setInput` may retarget a live pane at a **different session**. The portal is
 *   updated in place rather than torn down, so React reconciles one subtree
 *   instead of remounting - but the `sessionId` prop change is what makes the
 *   content follow. Missing this shows stale content on tab switch.
 * - `clearInput` empties the pane while keeping it alive for the next input.
 * - `setEditorVisible(false)` hides it. We **keep the portal mounted**: the
 *   transcript subscription and the scroll position survive a tab switch, which
 *   is what a chat UI should do. The cost is that a hidden session keeps its
 *   store subscription; that is one cheap zustand selector per open tab.
 * - `dispose` runs when the group closes. Panes are **per group**, so moving a
 *   tab to another group disposes this pane and creates a new one there: the
 *   React subtree is rebuilt and **scroll position resets, deliberately** - there
 *   is no view state to carry because the transcript re-renders from the store.
 * - Unregistration is **synchronous and happens before** the host node leaves the
 *   document. A portal left pointing at a detached node keeps running effects
 *   against DOM nobody can see.
 *
 * The registry is keyed by **pane instance**, not by `sessionId`: the same
 * session can legitimately be open in two groups, and a session-keyed map would
 * have the second open steal the first's host.
 *
 * ## Closing a tab does not end the session
 *
 * Explicit, because it is the one thing a user cannot undo. Closing a session tab
 * disposes the pane, which unmounts `SessionPanel`, which `detach`es the viewer.
 * `detach` is a subscription teardown - the agent keeps running on the daemon and
 * the session reappears in the chat list. Nothing here calls any end/kill path.
 */

import { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";
import type { ReactNode } from "react";
import { SessionPanel } from "../components/SessionPanel.js";
import { DraftPanel } from "../components/draft/DraftPanel.js";
import { DraftPaneBody } from "../components/draft/DraftPaneBody.js";
import { ForkDraftPanel } from "../components/branch/ForkDraftPanel.js";
import { FORK_DRAFT_PREFIX } from "../store/forkDrafts.js";
import { draftPaneMachineId } from "./draftPane.js";
import { COMPOSER_FOCUS_ATTR } from "../components/transcript/Transcript.js";
import { TERMINAL_FOCUS_ATTR } from "../components/terminal/ptyStream.js";
import { isWorkbenchStarted } from "./host.js";
import { reportWorkbenchProblem } from "./problems.js";
import { keepCloseChordInTextField } from "../hooks/useKeybindings.js";
import { registerMarkdownEditor } from "./markdownPane.js";
import { registerMcpPane } from "./mcpPane.js";
import { registerPreviewPane } from "./previewPane.js";
import { registerPluginEditor } from "./pluginPane.js";
import { refreshSubagentLabels, registerSubagentPane, setSubagentLabelSource } from "./subagentPane.js";
import { registerReviewPane } from "./reviewPane.js";
import { refreshShellLabels, registerShellPane } from "./shellPane.js";
import { addPortal, type PortalHandle } from "./portals.js";
import {
  DEFAULT_SESSION_VIEW_KIND,
  deserializeSessionEditor,
  serializeSessionEditor,
  sessionEditorMatches,
  type SessionViewKind,
} from "./sessionEditorInput.js";
import { editorTitle } from "../lib/tooltip.js";

/**
 * Stable across releases: it is persisted inside the editor-part layout.
 *
 * One type id for one kind of editor - a session - whichever of its views the
 * pane happens to be showing.
 */
export const SESSION_EDITOR_TYPE_ID = "cadre.sessionEditor";

/**
 * The scheme a session tab is addressed by. **Identity only, never storage.**
 *
 * A session is not a file and nothing may try to read one: there is no
 * filesystem provider for this scheme and there will not be. It exists because
 * two pieces of the workbench address editors by resource rather than by input:
 *
 * - `IHistoryService.reopenLastClosedEditor` (Ctrl+Shift+T) records a closed
 *   editor only if `EditorInput.toUntyped()` returns something, and
 *   `SimpleEditorInput.toUntyped()` returns `undefined` when `resource` is unset.
 *   Without a resource the shortcut is silently inert on session tabs.
 * - `IEditorResolverService` turns that untyped form back into a typed input, by
 *   matching a glob against `<scheme>:<path>`.
 *
 * Kept distinct from `cadre://` (files) on purpose: that scheme *does* have a
 * provider, and a session id colliding with a machine authority would route file
 * reads at a session.
 *
 * **It addresses a session, never a view of one.** A resource *is* an editor's
 * identity to the resolver and to reopen-closed-editor, and a session's three
 * views are one editor - so putting the view in the URI would re-create, one
 * layer down, exactly the second tab {@link sessionEditorMatches} exists to
 * prevent.
 */
export const SESSION_SCHEME = "cadre-session";

/**
 * Scheme-scoped, and that is load-bearing.
 *
 * `globMatchesResource` matches against the **basename** unless the pattern
 * contains a `/`, in which case it matches `${scheme}:${path}`. A bare `*` would
 * therefore claim every resource in the app - including `cadre://` files - and
 * open them as session panes. The `/` in this pattern is what confines it.
 *
 * `**` spans separators, which the canonical path (`cadre-session:/s-1`) does not
 * need for an ordinary id but does for one containing a `/`.
 */
const SESSION_RESOURCE_GLOB = `${SESSION_SCHEME}:/**`;

// ---------------------------------------------------------------------------
// Injected app knowledge
// ---------------------------------------------------------------------------

export type LabelSource = (sessionId: string) => string | undefined;

let labelSource: LabelSource = () => undefined;

/**
 * Supply tab titles. Injected rather than imported so this module never reaches
 * the store (and so the scenarios page can supply its own).
 */
export function setSessionLabelSource(source: LabelSource): void {
  labelSource = source;
  // A subagent tab is named the way its session row is, on the same schedule.
  setSubagentLabelSource(source);
  refreshSessionLabels();
}

// ---------------------------------------------------------------------------
// Runtime types (structural, so nothing here forces an eager VS Code import)
// ---------------------------------------------------------------------------

interface Disposable {
  dispose(): void;
}

/** What we need of a `SessionEditorInput` without naming its VS Code base class. */
export interface SessionInputLike extends Disposable {
  readonly sessionId: string;
  /**
   * The view this tab should come back on. Written by whichever pane last
   * switched; read when a pane takes the input. Not identity - see
   * {@link sessionEditorMatches}.
   */
  view: SessionViewKind;
  isDirty(): boolean;
  setDirty(dirty: boolean): void;
  refreshLabel(): void;
}

interface PaneEntry {
  sessionId: string;
  /**
   * The view **this pane** is showing.
   *
   * Held per pane rather than on the input so that two groups showing one session
   * can look at different things - a transcript beside its own terminal is the
   * side-by-side the old two-tabs design bought with a duplicate tab, and this is
   * what is left of it once the tab is one. The input keeps the most recent choice
   * for persistence only.
   */
  kind: SessionViewKind;
  portal: PortalHandle;
  /** Show another view of the same session. See {@link showSessionView}. */
  show(kind: SessionViewKind): void;
  /**
   * Re-render this pane's subtree unchanged.
   *
   * For the one thing that can change *outside* React: whether the group's title bar has taken the
   * header slot yet. The bar is built after the first editor opens in a group, so the pane's opening
   * render always runs too early to find it; this is how the answer gets revised without pretending
   * the session or the view changed. Unlike {@link show} it has no early-out - being a no-op when
   * nothing moved is the caller's job, and {@link SessionEditorPane.attachTitleSlot} does it.
   */
  repaint(): void;

  /**
   * Re-read whether this pane's group has a title bar to lend, and repaint if the answer moved.
   *
   * What {@link SessionEditorPane.layout} does on every relayout, exposed so that
   * {@link refreshSessionTitleBars} can drive it from an input that causes no relayout at all.
   */
  retitle(): void;
}

/** Live panes, keyed by pane identity (one entry per pane, i.e. per group). */
const panes = new Map<object, PaneEntry>();

/**
 * Re-read every open pane's claim on its group's title bar.
 *
 * The layout mode is the one input to {@link titleBarSlot} that changes without a pane being
 * touched: no editor opens, no session changes, and - measured - no relayout happens either,
 * because leaving buddy mode deliberately leaves the groups exactly as they are. So `layout()`
 * never hears about it, and the hoisted name sat in a strip that had just got its tabs back,
 * halving it. `AppShell` calls this when the mode changes.
 *
 * A no-op for every pane whose answer did not move: {@link SessionEditorPane.attachTitleSlot}
 * reports whether it did, and nothing repaints unless it says so.
 */
export function refreshSessionTitleBars(): void {
  for (const entry of panes.values()) entry.retitle();
}

/**
 * Point every pane showing this session at a view.
 *
 * The way an *outside* caller changes the view, now that doing so is not an
 * `openEditor` any more. Only reached when a caller names a kind explicitly:
 * opening a session with no kind must leave the view alone, or clicking a
 * conversation in the chat list would drag a reader out of the terminal they
 * were working in.
 *
 * **Every** pane of that session, not the focused one, and that is a known
 * coarseness rather than an oversight: a session open in two groups deliberately
 * showing two different views would have both moved. It is reachable only from a
 * caller that names a kind, and today no production caller does - `AppShell` and
 * the chat list both open without one, and the in-pane switch never comes through
 * here. Narrowing it wants the *target group*, which this module would have to be
 * handed rather than guess; the day a caller needs it, that is the change.
 */
function showSessionView(sessionId: string, kind: SessionViewKind): void {
  for (const entry of panes.values()) {
    if (entry.sessionId === sessionId) entry.show(kind);
  }
}

/** The open inputs, so labels can be refreshed and tabs found by session. */
const openInputs = new Set<SessionInputLike>();

/**
 * Who wants to know that a session tab went away, keyed by nothing because there is one event.
 *
 * Module scope beside `openInputs`, and for the same reason: `track` is the one place every input's
 * lifetime is observed, and it runs inside the registration closure while a listener is added from
 * outside it. Only the draft panes actually care today -- a closed draft with no folder is discarded
 * rather than left as a row nobody can explain -- but the event is about the tab, not about drafts,
 * so it is not narrowed to them here.
 */
const closeListeners = new Set<(sessionId: string) => void>();

/**
 * Whether any tab still shows this session (#975).
 *
 * A session restored into two groups has an input per group, and an input is disposed alone - so
 * "a tab of this session closed" is not "this session's tabs are gone". `track` drops the disposed
 * input from {@link openInputs} before the close listeners run, which is what makes this answer the
 * question after the close rather than before it.
 */
export function sessionEditorOpen(sessionId: string): boolean {
  for (const input of openInputs) if (input.sessionId === sessionId) return true;
  return false;
}

/** Test/inspection seam: which sessions are mounted, and how many times each. */
export function mountedSessionPanes(): string[] {
  return [...panes.values()].map((entry) => entry.sessionId);
}

export function refreshSessionLabels(): void {
  for (const input of openInputs) input.refreshLabel();
  refreshSubagentLabels();
  // A shell tab is titled from its row in the parent's transcript, on the same schedule.
  refreshShellLabels();
}

/**
 * The React subtree for one pane, on one view.
 *
 * `onOpenView` **changes this pane** rather than opening an editor, which is the
 * whole of "chat and terminal share a tab": switching the view is pane state, so
 * there is no `openEditor` to succeed or fail and no second tab to appear. It used
 * to call `openSessionEditor(sessionId, next)` and report a rejection, because a
 * view switch really was an editor open back when the view was part of identity.
 */
function body(
  sessionId: string,
  kind: SessionViewKind,
  onOpenView: (next: SessionViewKind) => void,
  headerSlot: HTMLElement | undefined,
): ReactNode {
  /**
   * A draft chat rides this editor under a synthetic id, so the branch is here rather than in a
   * second editor type - see `draftPane.ts` for why. The `kind` is ignored deliberately: a draft has
   * one view, and the switch that would offer the others is `SessionPanel`'s.
   *
   * In buddy mode a draft takes the window the way a session does: {@link DraftTitleBar} goes into
   * the strip its tab used to fill, naming it and carrying the close button that is an unsent chat's
   * only discard. Without it the strip kept a tab, and a new chat read as a tab opened beside the
   * conversation rather than as the page that replaced it.
   */
  const draftMachineId = draftPaneMachineId(sessionId);
  if (draftMachineId !== undefined) {
    return (
      <DraftPaneBody
        draftMachineId={draftMachineId}
        headerSlot={headerSlot}
        onClose={() => closeFromHeader(sessionId)}
        panel={draftMachineId.startsWith(FORK_DRAFT_PREFIX)
          ? <ForkDraftPanel key={draftMachineId} id={draftMachineId} />
          : <DraftPanel key={draftMachineId} machineId={draftMachineId} />}
      />
    );
  }
  return (
    <SessionPanel
      key={sessionId}
      sessionId={sessionId}
      kind={kind}
      onOpenView={onOpenView}
      headerSlot={headerSlot}
      {...(headerSlot === undefined ? {} : { onClose: () => closeFromHeader(sessionId) })}
    />
  );
}

/**
 * The header's Close button (#975): every tab of this session, in every group, and nothing else.
 *
 * **Only where the header has taken the tab's place** - buddy mode, where `titleBarSlot` hoists it
 * into the strip whose tabs are hidden, and with them the only close button a chat had. In the
 * workbench layout the tab is on screen with its own close, directly above the header; a second one
 * there would say the same thing twice, so the header offers none and the tab's does the job.
 *
 * Every group rather than this pane's, because the button reads as "close this chat", and a copy left
 * open in a split would keep it selected under a sidebar that says otherwise. The deselection that
 * follows is `AppShell`'s close listener, the same one the workbench's own tab close reaches.
 */
function closeFromHeader(sessionId: string): void {
  void closeSessionEditor(sessionId).catch((error: unknown) => {
    reportWorkbenchProblem("Could not close the chat", error);
  });
}

/** The class on the node `panes.tsx` lends the editor group's title bar. */
export const SESSION_TITLEBAR_CLASS = "cadre-session-titlebar";

/**
 * On the pane host while it is showing an unsent chat rather than a conversation.
 *
 * It once kept a draft's tab on screen in buddy mode, because a draft hoisted no header and the tab
 * was its only discard ("an unsent chat lasts as long as the pane showing it"). That made a new chat
 * look like a tab beside the conversation instead of the page that replaced it, so a draft now
 * hoists {@link DraftTitleBar} - its name and the close button - and loses its tab like a session.
 * The attribute stays as the hook tests and styles use to tell the two kinds of pane apart.
 */
export const DRAFT_PANE_ATTR = "data-cadre-draft";

/**
 * Claim the strip the session's tabs used to fill, and hand it to the pane's header.
 *
 * `.tabs-and-actions-container` is the flex row inside the group's own `.title`. It holds the tabs
 * on the left and `.editor-actions` on the right, and this inserts one node between them - so the
 * header takes the space the tabs are no longer using (`styles.css` hides `.tabs-container` for
 * this group) and Split Editor stays exactly where it was, on the right.
 *
 * **Inserted rather than replacing anything.** `.editor-actions` is the route to the file previewer
 * (`splitGuard.ts` answers the command), and the tabs control still owns every node it renders: a
 * strip we rebuilt would be a strip VS Code repaints out from under us on the next option change.
 *
 * `:scope >` on the title, because a group in a split holds no other group but the *editor part*
 * above it does - a bare `.title` descendant search from the wrong starting node finds a sibling
 * group's bar and puts this session's name over somebody else's editor.
 *
 * Returns `undefined` when the bar is not there to lend. That is not a failure worth throwing over:
 * a pane whose group has no title control renders its header inline, which is the same thing every
 * `SessionPanel` outside a workbench does.
 */
/**
 * The header's own element, carrying the one listener that makes it usable where it now lives.
 *
 * `EditorGroupView.doTrackFocus` focuses the group on any mousedown inside its title container - on a
 * `setTimeout`, so a frame after the click - and {@link SessionEditorPane.focus} focuses the composer.
 * Hoisted into that container, the session's name therefore took focus on mousedown and lost it again
 * before a keystroke could land: the caret appeared in the message box, and the input's `onBlur`
 * committed the name it had never been allowed to change. Measured, not deduced - clicking the name
 * left `document.activeElement` on the composer's textarea.
 *
 * VS Code exempts `.monaco-action-bar` from that rule, and borrowing the class would borrow its
 * styling with it, so the event is stopped at the header instead. Its listener is on the group's title
 * container, an ancestor, and the handler is a plain bubbling one, so this single `stopPropagation` is
 * enough - and it wants to cover the whole header rather than the input alone, since pressing `Done`
 * has no more business moving the caret into the composer than renaming does.
 */
function newTitleSlot(): HTMLElement {
  const slot = document.createElement("div");
  slot.addEventListener("mousedown", (event) => event.stopPropagation());
  // The rename field lives here in buddy mode, so the close chord must stay in it (#975).
  slot.addEventListener("keydown", keepCloseChordInTextField);
  return slot;
}

function titleBarSlot(pane: HTMLElement, existing: HTMLElement | undefined): HTMLElement | undefined {
  /*
    **Buddy mode only, and this is the whole reason the check exists.** There the group holds exactly
    one editor for the life of the session, so its tabs say nothing and the strip is free. Workbench
    mode is the opposite: tabs are how a reader moves between editors, and measured, hoisting there
    split a 856px strip into 428px of tabs and 428px of header - a title beside a tab bearing the same
    title, with both squeezed. So the strip is only claimed where the tabs were already redundant.

    Read from the DOM rather than from the store because this is not a React component and must not
    grow a subscription: `AppShell` stamps `data-layout-mode` on the element the buddy CSS already
    hangs off, and `layout()` re-runs on the relayout a mode change causes, which is what makes the
    attribute enough. A mode change causes no relayout of its own, though - see
    `refreshSessionTitleBars`, which is how the panes hear about one.
  */
  const buddy = pane.closest("[data-layout-mode]")?.getAttribute("data-layout-mode") === "buddy";
  const group = pane.closest(".editor-group-container");
  // A draft claims the strip too: it hoists `DraftTitleBar`, which carries its close button.
  const row = buddy ? group?.querySelector(":scope > .title .tabs-and-actions-container") : undefined;
  if (!row) {
    // Detached, not dropped. The node is this pane's, and leaving mode returns the header to the pane
    // rather than orphaning it - `headerSlot` reads connectivity, so a detached slot is no slot.
    existing?.remove();
    return existing;
  }
  // Re-attached rather than re-created when it has been evicted, so the React portal pointed at this
  // node survives a title control that rebuilt its children.
  const slot = existing ?? newTitleSlot();
  slot.className = SESSION_TITLEBAR_CLASS;
  if (slot.parentElement !== row) row.insertBefore(slot, row.querySelector(".editor-actions"));
  return slot;
}

/**
 * `cadre-session:/<sessionId>`.
 *
 * The id goes in the **path**, not the authority: `URI.toString()` lower-cases an
 * authority, so a session id with upper-case characters would not survive the
 * round trip through the untyped form, and the reopened tab would address a
 * session that does not exist. A path segment is preserved verbatim (and
 * percent-encoded where it has to be).
 *
 * **The view is deliberately absent.** This used to be `/<kind>/<sessionId>`,
 * because a session was open as several tabs at once and a resource is an
 * editor's identity - one URI for a transcript and its diff would have made them
 * the same editor to `matches()`, to the resolver and to reopen-closed-editor.
 * With the three views collapsed into one tab that is precisely the answer
 * wanted: one session, one resource, one editor, whatever the pane is showing.
 */
export function sessionResource(ref: { sessionId: string }): URI {
  return URI.from({ scheme: SESSION_SCHEME, path: `/${ref.sessionId}` });
}

/**
 * The tab icon for a session, as a **codicon id**, because a session is not a file.
 *
 * Nothing needed this while no file icon theme was registered: with the theme
 * off, `EditorInput.getIcon()` returning nothing left the tab bare and so did
 * everything else. With Seti on, `getIconClasses` falls back to the *resource* -
 * `cadre-session:/<id>` - and an extensionless path resolves to Seti's
 * `_default` glyph, so every session tab would wear a generic text-file icon
 * next to the real one on `sample.ts`. That is worse than no icon: it asserts
 * something false about what the tab holds.
 *
 * Returning a `ThemeIcon` is how VS Code's own non-file editors (Settings,
 * Keybindings, Welcome) opt out - `getIconClasses` short-circuits to
 * `codicon-<id> predefined-file-icon` and never consults the file icon theme.
 * The codicon only paints while an icon theme is active
 * (`.monaco-workbench:not(.file-icons-enabled) .predefined-file-icon::before {
 * content: unset }`), which is the other half of why this belongs with the theme
 * registration rather than before it.
 *
 * **One icon, not one per view**, now that a session is one tab. The view is pane
 * state and a pane is per group, so the same session open in two groups can be on
 * two different views - an icon that followed the view would have to pick one of
 * them and would then be wrong in the other tab. The tab says "this is a
 * conversation"; what you are looking at is said by the switch inside it.
 */
export function sessionEditorIcon(): { id: string } {
  return { id: "comment-discussion" };
}

/**
 * The session a `cadre-session:` resource names, or undefined for anything else.
 *
 * Strict about the *shape*, not just the scheme, and that is the point.
 * `globMatchesResource` matches on `${scheme}:${path}` alone - authority, query
 * and fragment are not part of the comparison - so `cadre-session://host/s-1`
 * and `cadre-session:/s-1?v=2` would both reach this resolver and, on a laxer
 * reading, both alias one tab. Only the canonical form {@link sessionResource}
 * emits is accepted; everything else is somebody else's problem, or nobody's.
 *
 * **The kinded form `/<kind>/<sessionId>` an earlier build emitted is *not*
 * accepted**, and the reason is that accepting it cannot be done unambiguously.
 * A session whose id begins `chat/` has the canonical resource
 * `cadre-session:/chat/s-1`, which is character-for-character the legacy resource
 * of the session `s-1` - so a parser that honoured both would have to pick, and
 * whichever it picked would sometimes focus a different conversation than the one
 * addressed. Nothing is lost by declining: a resource is derived from a live
 * input and never read back from storage, and the state that *does* outlive a
 * build is the serializer payload, which migrates
 * ({@link deserializeSessionEditor}). The most a rejection costs is one
 * Ctrl+Shift+T for a tab closed by a build that is no longer running.
 */
export function sessionRefFromResource(resource: URI): { sessionId: string } | undefined {
  if (resource.scheme !== SESSION_SCHEME) return undefined;
  if (resource.authority || resource.query || resource.fragment) return undefined;
  // The leading slash is required, not stripped opportunistically: `URI.parse`
  // reads `cadre-session:s-1` as an opaque path with no slash, which is a
  // *different* resource string for the same tab.
  if (!resource.path.startsWith("/")) return undefined;
  // Everything after it is the id, separators and all - so a `/` in an id is
  // carried rather than parsed, which is what makes this exact.
  const sessionId = resource.path.slice(1);
  return sessionId ? { sessionId } : undefined;
}

/**
 * Whether a tab is one the editor layout should remember across a restart.
 *
 * A **draft** tab is not, and this is the one predicate that decides it.
 *
 * A restored draft tab put the new-chat surface on screen at boot with nothing selected -- the
 * greeting filling the editor area before the reader had asked for anything -- and it did so even
 * for a draft that had since been sent, because the pane re-mints one when the tab comes back
 * holding nothing (`DraftPanel`'s mint effect). Refusing the serialization is what makes "nothing
 * selected" look like nothing.
 *
 * Nothing is lost with it. A draft worth keeping is one with a folder chosen (`draftIsDurable`),
 * that one is persisted in the settings document rather than in the editor layout, and it keeps its
 * row under its machine -- so it comes back one click away instead of unbidden. A draft *without* a
 * folder does not survive the close at all, which is the same rule seen from the other side.
 *
 * Module level, beside the resource helpers, for the reason this file's test header gives: the
 * serializer itself needs a live workbench, and this is the half of it that is a decision.
 */
export function sessionEditorIsPersistable(sessionId: string): boolean {
  const draft = draftPaneMachineId(sessionId);
  return draft === undefined || draft.startsWith(FORK_DRAFT_PREFIX);
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

interface SessionPaneApi {
  openSession(sessionId: string, kind?: SessionViewKind, replaceDraft?: boolean): Promise<void>;
  /** Closes this session's tab wherever it is open. Does not end the session. */
  closeSession(sessionId: string): Promise<void>;
  /** The session shown by the active editor, if the active editor is a session. */
  activeSessionId(): string | undefined;
  onDidChangeActiveSession(listener: (sessionId: string | undefined) => void): Disposable;
  /** A session tab was closed. Fires for draft tabs too, under their synthetic id. */
  onDidCloseSession(listener: (sessionId: string) => void): Disposable;
  /** Test seam: set the dirty flag of an open session input. */
  setSessionDirty(sessionId: string, dirty: boolean): void;
  isSessionDirty(sessionId: string): boolean;
  dispose(): void;
}

let api: Promise<SessionPaneApi> | undefined;

const INERT: SessionPaneApi = {
  openSession: async () => {},
  closeSession: async () => {},
  activeSessionId: () => undefined,
  onDidChangeActiveSession: () => ({ dispose() {} }),
  onDidCloseSession: () => ({ dispose() {} }),
  setSessionDirty: () => {},
  isSessionDirty: () => false,
  dispose: () => {},
};

/**
 * Register the session editor pane, its input type and its serializer.
 *
 * Must be **started before `initialize()`** - see the call in `services.ts`, which
 * starts it there and awaits it afterwards. The registrations below are registry
 * writes and a deferred `withReadyServices` callback, so none of them needs a
 * service graph; what does need the ordering is the editor part's layout restore,
 * which drops a persisted session tab whose serializer is not registered yet.
 *
 * Without a workbench it resolves to an inert API rather than importing the
 * service graph, which is what lets `AppShell` call `openSessionEditor`
 * unconditionally and still render in a jsdom unit test.
 *
 * The class bodies live inside the async body because their base classes only
 * exist once the (dynamically imported) VS Code module has loaded - a static
 * `extends` would pull the whole service graph into every test that imports this.
 */
export function initSessionPanes(): Promise<SessionPaneApi> {
  if (!isWorkbenchStarted()) return Promise.resolve(INERT);
  // The return type is spelled out because the `.catch` below breaks the contextual typing the
  // assignment to `api` used to supply.
  api ??= (async (): Promise<SessionPaneApi> => {
    /**
     * The `.md` preview editor, registered from here rather than from `services.ts`.
     *
     * It has to be in place *before* anything opens a file, or the first `.md`
     * opened on a cold start resolves to the text editor and the preview only
     * appears on the second try. `services.ts` awaits this function as the last
     * step of `initWorkbench` and `openFileEditor` waits on `workbenchReady()`,
     * so this is the one hook with that guarantee - and both registrations are
     * the same kind of thing (a custom editor pane plus its serializer), so they
     * belong on the same schedule.
     *
     * **Started here, awaited at the bottom.** `await`ing it on this line instead
     * costs the session registrations below several microtasks - five dynamic
     * imports and three `getService` calls - and that is enough to miss the
     * editor part's layout restore: a persisted session tab whose serializer is
     * not yet registered is dropped. The failure is almost invisible, because the
     * *active* session's tab is reopened a moment later by `AppShell` anyway; only
     * a second, inactive session tab actually disappears. Measured, not guessed -
     * `e2e/workbench.spec.ts`'s "a session that no longer exists restores as a tab
     * that explains itself" fails with the await and passes without it.
     */
    const markdownReady = registerMarkdownEditor();
    // The file previewer's placeholder pane, on the same schedule and for the same reason: its
    // serializer has to exist before the editor part restores a persisted previewer column.
    const previewReady = registerPreviewPane();
    // The subagent pane, for the same reason again: a persisted subagent tab needs its serializer in
    // place before the restore, and its resolver before buddy mode's memory reopens one by resource.
    const subagentReady = registerSubagentPane();
    // The shell pane, the subagent pane's sibling: a persisted shell tab needs the same two things.
    const shellReady = registerShellPane();
    // And the MCP column, for the same reason again.
    const mcpReady = registerMcpPane();
    // The plugin editor pane, on the same schedule and for the same reason: its serializer has to
    // exist before the editor part restores a persisted plugin tab, or that tab is silently
    // dropped rather than validated against the enabled-plugin registry and reopened.
    const pluginPaneReady = registerPluginEditor();
    // The Review tab (per-session file edits), for the subagent pane's reason once more.
    const reviewReady = registerReviewPane();
    /*
      Settled rather than awaited, and settled *here* so that nothing below has to remember to.

      All seven of those calls register something before they resolve, so from this line on there
      are registry entries this attempt is responsible for even though it cannot name them yet. Every
      failure path below therefore goes through `adoptSiblings()` first - the dynamic imports
      included, and the synchronous registry writes especially, since a write that throws is
      exactly the case where these are still in flight and would otherwise be abandoned.

      `allSettled` also never rejects, which is what marks every rejection handled: awaiting them in
      sequence would leave a later one's rejection unobserved whenever an earlier one rejected first.
    */
    const siblings = Promise.allSettled([
      markdownReady,
      previewReady,
      subagentReady,
      shellReady,
      mcpReady,
      pluginPaneReady,
      reviewReady,
    ]);

    /**
     * Everything this attempt has registered, in the order it registered it.
     *
     * Its own list rather than three names because it is *owned*: either the returned `dispose()`
     * releases it or {@link releaseRegistrations} does, and both hand ownership over as they go.
     */
    const registrations: Disposable[] = [];

    /**
     * Undo every registry write this attempt made.
     *
     * `splice`, not a plain walk: the list is emptied as it is released, so a second call - a
     * double `dispose()`, or a `dispose()` racing the failure path - cannot delete an entry that a
     * *later* `initSessionPanes()` has since registered under the same id. These disposables are
     * `Map.delete` closures over a registry keyed by type id; they do not know which attempt made
     * them, and would unregister a live one just as happily.
     */
    function releaseRegistrations(): void {
      for (const entry of registrations.splice(0)) entry.dispose();
    }

    /**
     * Wait for the two registrations started at the top and take ownership of whichever landed.
     *
     * Safe to release rather than merely to forget: both of those disposables clear their own
     * module memo, so a later `registerMarkdownEditor()` re-registers instead of handing back a
     * dead handle.
     *
     * Idempotent, because both the failure paths and the success path call it and the second call
     * must not add the same handles twice - `releaseRegistrations` would then dispose each of them
     * twice, and the second dispose could take out a *later* attempt's entry under the same id.
     */
    let adoptedSiblings = false;
    async function adoptSiblings(): Promise<Awaited<typeof siblings>> {
      const outcomes = await siblings;
      if (!adoptedSiblings) {
        adoptedSiblings = true;
        for (const outcome of outcomes) {
          if (outcome.status === "fulfilled") registrations.push(outcome.value);
        }
      }
      return outcomes;
    }

    /*
      Routed through the cleanup as well, because a dynamic import is a failure path like any
      other - a chunk that does not arrive rejects here, above every registry write this function
      makes but *below* the two it has already started. Leaving it out would make the sentence
      above false in the one place nothing else covers.
    */
    const loaded = await Promise.all([
      import("@codingame/monaco-vscode-views-service-override"),
      import("@codingame/monaco-vscode-api"),
    ]).catch(async (err: unknown) => {
      await adoptSiblings();
      releaseRegistrations();
      throw err;
    });
    const [
      {
        EditorPane,
        SimpleEditorInput,
        RegisteredEditorPriority,
        registerEditor,
        registerEditorPane,
        registerEditorSerializer,
        ConfirmResult,
        isEditorPartVisible,
      },
      { getService, IEditorService, IEditorGroupsService },
    ] = loaded;

    /**
     * Carries a `sessionId` and a `cadre-session:` resource that is **identity,
     * not storage** (see {@link SESSION_SCHEME}). `matches()` and `typeId` are
     * what let the editor part de-duplicate tabs and restore them - without a
     * stable `typeId` the restored tab comes back as an unknown editor.
     *
     * The resource is derived from the session alone, so it agrees with
     * `matches()` by construction: two inputs are the same editor exactly when
     * they address the same session. Anything less and the input-keyed and
     * resource-keyed halves of the workbench would disagree about how many tabs
     * exist.
     *
     * `view` is **not** identity and deliberately not in the resource: it is the
     * view a restored tab should come back on, written by whichever pane last
     * switched. See {@link PaneEntry.kind} for why the live answer is the pane's.
     */
    class SessionEditorInput extends SimpleEditorInput implements SessionInputLike {
      static readonly ID = SESSION_EDITOR_TYPE_ID;

      /**
       * The label last handed to `setName`, so {@link refreshLabel} can skip a no-op.
       *
       * Kept beside the base class's `name` rather than read back out of it, and
       * **not** compared against `getName()`: that override returns
       * `composeName()`, so comparing to it would always find the two equal and no
       * tab would ever be renamed. This cache cannot go stale either, because
       * `refreshLabel` is the only caller of `setName` on this class.
       */
      private lastLabel: string | undefined;

      constructor(
        readonly sessionId: string,
        public view: SessionViewKind = DEFAULT_SESSION_VIEW_KIND,
      ) {
        super(sessionResource({ sessionId }));
        this.closeHandler = {
          // Closing a session tab is not destructive (the agent keeps running),
          // so there is nothing to confirm unless the input was marked dirty.
          showConfirm: () => this.isDirty(),
          confirm: async () => {
            confirmations.push(this.sessionId);
            return ConfirmResult.DONT_SAVE;
          },
        };
        this.refreshLabel();
      }

      get typeId(): string {
        return SessionEditorInput.ID;
      }

      /**
       * The session's name, undecorated.
       *
       * It used to be suffixed with the view (`Name (terminal)`), because two
       * tabs of one session that render identical labels cannot be told apart.
       * There is only one tab now, so the suffix would decorate a name with
       * something that is not a property of the tab - and it would change under
       * the reader every time they switched view.
       */
      private composeName(): string {
        return labelSource(this.sessionId) ?? this.sessionId;
      }

      override getName(): string {
        return this.composeName();
      }

      /**
       * The tab's hover, cut to tooltip length at `LONG` only. `SimpleEditorInput` falls both of
       * these back to the full name, and the tab strip's hover and the editor picker's description
       * hover draw it whole -- a pasted prompt as a wall of text (#976). See `editorTitle`.
       */
      override getTitle(verbosity?: number): string {
        return editorTitle(this.getName(), verbosity);
      }

      override getDescription(verbosity?: number): string {
        return editorTitle(this.getName(), verbosity);
      }

      /** See {@link sessionEditorIcon}: opts the tab out of the file icon theme. */
      override getIcon() {
        return sessionEditorIcon();
      }

      /**
       * Falls back to the raw session id, not to a generic "Session".
       *
       * The case that matters is a **restored tab for a session the daemon no
       * longer lists**: the label source has nothing to say about it, and a row
       * of identical "Session" tabs would make the one that died
       * indistinguishable from the ones that did not.
       */
      refreshLabel(): void {
        const next = this.composeName();
        /**
         * Compared, because `setName` is not free and does not compare for us:
         * `SimpleEditorInput.setName` fires `onDidChangeLabel` unconditionally, and
         * the tabs control, the editor title control and the history service all
         * listen for it. So a refresh that changed no title used to cost three
         * workbench updates per open tab - and refreshes arrive in bursts, one per
         * replayed transcript event.
         */
        if (next === this.lastLabel) return;
        this.lastLabel = next;
        this.setName(next);
      }

      override matches(other: unknown): boolean {
        if (other === this) return true;
        return (
          other instanceof SessionEditorInput &&
          sessionEditorMatches({ sessionId: this.sessionId }, { sessionId: other.sessionId })
        );
      }

      /**
       * What `IHistoryService` records when the tab closes, and hands back to
       * `IEditorService.openEditor` on Ctrl+Shift+T.
       *
       * `SimpleEditorInput` supplies `{ resource }`; the `override` is added so
       * the reopen resolves to *this* editor by id rather than by whichever
       * registration happens to claim the glob. Belt and braces - the
       * registration below is `exclusive` - but the failure it prevents is a
       * session reopening as an unreadable text editor.
       */
      override toUntyped() {
        return { resource: this.resource!, options: { override: SESSION_EDITOR_TYPE_ID } };
      }
    }

    /** Recorded rather than dialogued, so a close-confirm is assertable. */
    const confirmations: string[] = [];

    class SessionEditorPane extends EditorPane {
      private host: HTMLElement | undefined;
      /**
       * The node lent to the group's title bar, kept so it can be taken back.
       *
       * VS Code owns that bar and this pane owns this child of it, which makes removal on dispose a
       * requirement rather than tidiness: a group outlives the editors in it, so a slot left behind
       * would still be sitting in the strip when the next thing opens there.
       */
      private titleSlot: HTMLElement | undefined;

      /**
       * The slot as `SessionPanel` may use it: the node, but only while it is in the document.
       *
       * A React portal renders into whatever node it is handed, including one nobody can see - so
       * handing over a detached slot would not fall back to the pane, it would make the header
       * vanish. Connectivity is therefore the test at every call site, not just at the one that
       * detaches it.
       */
      private get headerSlot(): HTMLElement | undefined {
        return this.titleSlot?.isConnected === true ? this.titleSlot : undefined;
      }

      constructor(group: ConstructorParameters<typeof EditorPane>[1]) {
        super(SESSION_EDITOR_TYPE_ID, group);
      }

      protected createEditor(parent: HTMLElement): void {
        // Runs exactly once. Everything session-specific happens in setInput.
        const host = document.createElement("div");
        host.className = "cadre-session-pane";
        host.style.height = "100%";
        host.style.width = "100%";
        host.style.overflow = "hidden";
        host.setAttribute("data-cadre-session-pane", "");
        // Ctrl/Cmd+W typed in the composer stays there instead of closing the chat (#975).
        host.addEventListener("keydown", keepCloseChordInTextField);
        parent.appendChild(host);
        this.host = host;
      }

      override async setInput(
        input: Parameters<InstanceType<typeof EditorPane>["setInput"]>[0],
        options: Parameters<InstanceType<typeof EditorPane>["setInput"]>[1],
        context: Parameters<InstanceType<typeof EditorPane>["setInput"]>[2],
        token: Parameters<InstanceType<typeof EditorPane>["setInput"]>[3],
      ): Promise<void> {
        await super.setInput(input, options, context, token);
        const typed = input as SessionEditorInput;
        const sessionId = typed.sessionId;
        // The view the tab was left on. Taken from the input rather than kept
        // across a retarget: a pane retargeted at *another* session must not
        // inherit this one's view, because "I was looking at a terminal" is a
        // fact about a conversation and not about a rectangle.
        const kind = typed.view;
        const host = this.host;
        if (!host) return;
        host.setAttribute("data-session-id", sessionId);
        host.setAttribute("data-session-kind", kind);
        this.render(sessionId, kind, typed);
      }

      /**
       * Show one view of one session, and remember it.
       *
       * The single path both `setInput` and the in-pane view switch go through, so
       * a switch cannot leave `data-session-kind` disagreeing with what is
       * rendered. `input.view` is written on the way past for persistence only -
       * the live answer is the pane's, so two groups on one session can differ.
       */
      private render(sessionId: string, kind: SessionViewKind, input: SessionEditorInput): void {
        const host = this.host;
        if (!host) return;
        host.setAttribute("data-session-kind", kind);
        /*
          Before `attachTitleSlot()` below, which reads it: a pane retargeted from a draft to a
          session (or back) has to decide about the strip on the new input, not the old one.
        */
        if (draftPaneMachineId(sessionId) === undefined) host.removeAttribute(DRAFT_PANE_ATTR);
        else host.setAttribute(DRAFT_PANE_ATTR, "");
        input.view = kind;
        const onOpenView = (next: SessionViewKind): void => {
          // Guarded, not because a redundant render is expensive but because it
          // would remount nothing and re-run every effect in the subtree - and
          // `TerminalView` re-attaches on remount.
          if (panes.get(this)?.kind === next) return;
          this.render(sessionId, next, input);
        };
        const show = (next: SessionViewKind): void => {
          if (panes.get(this)?.kind === next) return;
          this.render(sessionId, next, input);
        };
        this.attachTitleSlot();
        /*
          Reads `this.titleSlot` when it runs, not when it was built, so a repaint after the bar
          finally appears picks up the slot without this closure being rebuilt.
        */
        const repaint = (): void => {
          panes.get(this)?.portal.update(body(sessionId, kind, onOpenView, this.headerSlot));
        };
        const retitle = (): void => {
          if (this.attachTitleSlot()) repaint();
        };
        const entry = panes.get(this);
        if (entry) {
          // Reuse: retarget the existing portal instead of remounting, so the
          // pane cannot keep showing the previous session or the previous kind.
          entry.sessionId = sessionId;
          entry.kind = kind;
          entry.show = show;
          entry.repaint = repaint;
          entry.retitle = retitle;
          entry.portal.update(body(sessionId, kind, onOpenView, this.headerSlot));
        } else {
          panes.set(this, {
            sessionId,
            kind,
            show,
            repaint,
            retitle,
            portal: addPortal(host, body(sessionId, kind, onOpenView, this.headerSlot)),
          });
        }
      }

      override clearInput(): void {
        this.unmount();
        this.host?.removeAttribute("data-session-id");
        this.host?.removeAttribute("data-session-kind");
        this.host?.removeAttribute(DRAFT_PANE_ATTR);
        super.clearInput();
      }

      /**
       * Take the title bar's slot if it is there to take, and say whether that answer just changed.
       *
       * Called from `render` *and* from `layout`, because neither alone is enough. The opening
       * render runs before the group has a title control at all - measured: the row exists a beat
       * later, and a pane that only looked once left its header in the pane forever, which is a
       * bug that hides, because the header still renders and merely sits 40px lower than intended.
       * `layout` is the callback that keeps arriving, so it is where the second look goes.
       *
       * Connectivity rather than identity is the signal. {@link titleBarSlot} hands back the same
       * node it was given whenever it can, so `slot !== previous` is false in exactly the case that
       * matters - a node built while there was no bar, and adopted once there was one.
       */
      private attachTitleSlot(): boolean {
        const host = this.host;
        if (!host) return false;
        const before = this.titleSlot?.isConnected === true;
        this.titleSlot = titleBarSlot(host, this.titleSlot);
        return (this.titleSlot?.isConnected === true) !== before;
      }

      override layout(dimension: { width: number; height: number }): void {
        if (!this.host) return;
        // Before the box is sized, so a header arriving in the strip and the pane being measured for
        // it happen in one frame rather than two.
        if (this.attachTitleSlot()) panes.get(this)?.repaint();
        // A definite box: the transcript scrolls itself and needs a resolved
        // height, and the pane's parent is sized by the grid, not by content.
        this.host.style.width = `${dimension.width}px`;
        this.host.style.height = `${dimension.height}px`;
      }

      protected override setEditorVisible(visible: boolean): void {
        // Deliberately keeps the portal mounted while hidden - see the header.
        super.setEditorVisible(visible);
      }

      /**
       * Focus the **composer**, and nothing else.
       *
       * This used to be `querySelector("textarea, input, [tabindex]")`, which reads like "the
       * composer, or failing that whatever is focusable". It is not: a selector list matches in
       * **document order**, never in selector order, so inside a `SessionPanel` it returned
       * `SessionHeader`'s rename `<input>` - the panel's *first* child - and never reached the
       * composer, its last. `openSessionEditor` opens without `preserveFocus`, so this runs on
       * every tab activation: activate a tab, type, click away, and the rename input's
       * `onChange`/`onBlur` pair had silently committed the message as the session's name.
       *
       * So the target is opt-in ({@link COMPOSER_FOCUS_ATTR}) rather than inferred. A pane with no
       * composer - the diff tab - focuses nothing beyond the container `super.focus()` already
       * took, which is the correct answer there: nothing in it is a text field, and renaming is a
       * deliberate act that starts with the user clicking the name.
       *
       * A **terminal** pane has a typing target that is not a composer: xterm's own hidden textarea,
       * marked with {@link TERMINAL_FOCUS_ATTR}. Both markers are opt-in and a pane has exactly one
       * kind, so the selector list cannot pick the wrong one; document order does not come into it.
       *
       * **The terminal arm is independently falsifiable now, and it did not used to be.** Measured
       * while this was driven through the group's tab: drop `TERMINAL_FOCUS_ATTR` from the selector
       * and the whole suite stayed green, because `TerminalView` focuses itself when its terminal
       * becomes ready and the browser keeps that focus across a tab switch, so only removing *both*
       * markers failed anything. The gate moved to the **chat list's row** when buddy mode stopped
       * showing that tab (#429), and a row is a real focus steal: the click lands on a `<button>` in
       * the sidebar, so the terminal's own focus is genuinely gone by the time the pane is asked to
       * put it back. Measured again after the move: dropping this one marker turns
       * `e2e/app-boot.spec.ts` red on its own. Recorded because the opposite fact was recorded here
       * for as long, and somebody weighing whether to delete this line deserves the current answer.
       * `engine.ts` carries a note about the same kind of pair, which this does not speak for.
       */
      override focus(): void {
        super.focus();
        this.host
          ?.querySelector<HTMLElement>(`[${COMPOSER_FOCUS_ATTR}], [${TERMINAL_FOCUS_ATTR}]`)
          ?.focus();
      }

      override dispose(): void {
        // Synchronous, and before super.dispose() removes the container.
        this.unmount();
        // After `unmount()`, which is what disposes the portal rendering into it: removing the node
        // first would leave React committing to DOM that is no longer in the document.
        this.titleSlot?.remove();
        this.titleSlot = undefined;
        panes.delete(this);
        super.dispose();
      }

      private unmount(): void {
        const entry = panes.get(this);
        if (!entry) return;
        entry.portal.dispose();
        panes.delete(this);
      }
    }

    /**
     * Thunks rather than one array literal, because a literal evaluates every element before
     * anything can hold the results: a throw from the second call would strand the first call's
     * handle with no way to release it. All three throw on a duplicate id, so that is this same
     * defect one layer up rather than a hypothetical one.
     */
    const pending: (() => Disposable)[] = [
      () =>
        registerEditorPane(SESSION_EDITOR_TYPE_ID, "Session", SessionEditorPane, [
          SessionEditorInput,
        ]),
      /**
       * The untyped -> typed direction, which is what makes reopen-closed-editor
       * work at all: `reopenLastClosedEditor` calls `openEditor` with the stored
       * *untyped* form, and without a resolver for the scheme that request has
       * nowhere to go but the text editor, which cannot read it.
       *
       * `exclusive`, so a user editor association cannot point this scheme at
       * something else, and glob-confined to `cadre-session:` so it cannot claim
       * anything it does not own.
       */
      () =>
        registerEditor(
          SESSION_RESOURCE_GLOB,
          {
            id: SESSION_EDITOR_TYPE_ID,
            label: "Session",
            // The type wants all three arms. Only `editor` does anything: the
            // resolver filters registrations out of the diff and merge paths when
            // they supply no `createDiffEditorInput`/`createMergeEditorInput`, and
            // we supply neither because a session has no text to compare. So these
            // are a declaration of intent, not a guarantee - the guarantee that a
            // `cadre-session:` resource cannot be opened as something else is
            // `canSupportResource` plus the glob, below.
            priority: {
              editor: RegisteredEditorPriority.exclusive,
              diff: RegisteredEditorPriority.exclusive,
              merge: RegisteredEditorPriority.exclusive,
            },
          },
          // The glob decides the scheme; this decides the *shape*. Without it a
          // request for `cadre-session:/` - which matches the glob - would reach a
          // factory with no session to build, and a throw inside `resolveEditor`
          // would surface as a broken `openEditor` rather than as "no editor for
          // this resource".
          { canSupportResource: (resource: URI) => sessionRefFromResource(resource) !== undefined },
          {
            createEditorInput: ({ resource }: { resource: URI }) => {
              const ref = sessionRefFromResource(resource);
              if (!ref) throw new Error(`not a session resource: ${resource.toString()}`);
              // Reuse the live input when this session is already open somewhere: a
              // second instance would be a second tab for one conversation, which
              // is the whole thing collapsing the views into one tab removes.
              const existing = findInput(ref.sessionId);
              return { editor: existing ?? track(new SessionEditorInput(ref.sessionId)) };
            },
          } as unknown as Parameters<typeof registerEditor>[3],
        ),
      () =>
        registerEditorSerializer(
          SESSION_EDITOR_TYPE_ID,
          // Cast: the serializer's `deserialize` is declared to return `EditorInput`,
          // a class this module cannot name statically without an eager VS Code
          // import. It returns a `SessionEditorInput`, which *is* one.
          class {
            /** See {@link sessionEditorIsPersistable}: draft tabs are deliberately not remembered. */
            canSerialize(editor: unknown): boolean {
              return sessionEditorIsPersistable((editor as SessionEditorInput).sessionId);
            }
            serialize(editor: unknown): string | undefined {
              const input = editor as SessionEditorInput;
              return serializeSessionEditor({ sessionId: input.sessionId, kind: input.view });
            }
            /**
             * A session that no longer exists still restores: at restore time the
             * daemon has not answered yet, so "unknown" and "gone" are
             * indistinguishable. The tab comes back and `SessionPanel` renders its
             * "this session is no longer available" state once the connection
             * proves it is gone - which is strictly better than dropping the tab,
             * because a dropped tab looks like data loss and cannot be reopened.
             *
             * A payload this build does not understand is a different case and gets
             * the opposite answer; a payload from a build that predates view kinds
             * is a third, and is migrated. Both live in
             * {@link deserializeSessionEditor}.
             */
            deserialize(_instantiationService: unknown, raw: string) {
              const ref = deserializeSessionEditor(raw);
              if (!ref) return undefined;
              return track(new SessionEditorInput(ref.sessionId, ref.kind));
            }
          } as unknown as Parameters<typeof registerEditorSerializer>[1],
        ),
    ];

    try {
      for (const register of pending) registrations.push(register());
    } catch (err) {
      await adoptSiblings();
      releaseRegistrations();
      throw err;
    }

    function track(input: SessionEditorInput): SessionEditorInput {
      openInputs.add(input);
      input.onWillDispose(() => {
        openInputs.delete(input);
        // Copied before the walk: a listener that disposes itself on the event would otherwise
        // mutate the set being iterated.
        for (const listener of [...closeListeners]) listener(input.sessionId);
      });
      return input;
    }

    /*
      Everything above this line is a registry *write*; everything below it can reject. That
      combination is a trap, and it is the one the "could not open the new chat" report walked into.

      `registerEditorPane`, `registerEditor` and `registerEditorSerializer` all throw on a duplicate
      type id - the serializer's message is literally "A editor serializer with type ID
      'cadre.sessionEditor' was already registered." A rejection down here drops the memo (the
      `.catch` at the bottom, deliberately: a cached failure could never be retried), so the next
      `openSessionEditor` re-runs this whole body and reaches those three calls again with the ids
      they already hold. The second attempt therefore dies *at the registration* rather than at
      whatever actually went wrong, and every attempt after it dies the same way. What a user sees
      is one real failure, then "already registered" for the life of the page.

      So an attempt that is going to reject undoes its own registry writes first. That is sound
      rather than hopeful: `EditorFactoryRegistry.registerEditorSerializer` returns a disposable that
      deletes both the constructor and the instance entry, and the pane and resolver registrations
      are the same shape, so a retry starts from the registry the first attempt found.

      `adoptSiblings()` rather than two sequential `await`s: both promises were *started* together
      above, so if the markdown one rejects the preview one still resolves to a live registration,
      and awaiting them in order would leak exactly the disposable this block exists to release.
      Whatever landed joins `registrations` for the same reason - from here on there is one list of
      things this attempt owns, and either the returned `dispose()` releases it or a catch does.
    */
    const [editorService, groupsService] = await (async () => {
      const [markdown, preview, subagent, shell, mcp, plugin, review] = await adoptSiblings();
      try {
        if (markdown.status === "rejected") throw markdown.reason;
        if (preview.status === "rejected") throw preview.reason;
        if (subagent.status === "rejected") throw subagent.reason;
        if (shell.status === "rejected") throw shell.reason;
        if (mcp.status === "rejected") throw mcp.reason;
        if (plugin.status === "rejected") throw plugin.reason;
        if (review.status === "rejected") throw review.reason;
        const editors = await getService(IEditorService);
        const groups = await getService(IEditorGroupsService);
        // The editor part restores its persisted layout during `initialize`; opening
        // before that finishes races the restore.
        await groups.mainPart.whenRestored;
        return [editors, groups] as const;
      } catch (err) {
        releaseRegistrations();
        throw err;
      }
    })();

    /**
     * Wait until the editor part is on screen.
     *
     * Not defensive padding - it is load-bearing, and it is the single most
     * surprising thing in this file. `views-service-override` builds
     * `IEditorService` as `MonacoEditorService(openEditorFallback,
     * isEditorPartVisible)`, and when the part is **not visible** that service
     * hands the request to the fallback instead of opening a tab. Our fallback is
     * `undefined`, so `openEditor` resolves with `undefined`, opens nothing and
     * reports no error whatsoever.
     *
     * The part becomes visible when `AppShell` mounts `WorkbenchPart`, which is a
     * React effect - strictly later than the effect that opens the active
     * session's tab. So without this wait the very first session tab is silently
     * dropped on every cold start, and only on cold start, which is exactly the
     * kind of failure that ships.
     */
    async function whenEditorPartVisible(): Promise<void> {
      if (isEditorPartVisible()) return;
      await new Promise<void>((resolve) => {
        // Bounded: a page that never mounts the editor part must not leave this
        // pending forever. Giving up means the open is a no-op, as it is today.
        const deadline = Date.now() + 15_000;
        const poll = () => {
          if (isEditorPartVisible() || Date.now() > deadline) resolve();
          else requestAnimationFrame(poll);
        };
        requestAnimationFrame(poll);
      });
    }

    function findInput(sessionId: string): SessionEditorInput | undefined {
      for (const group of groupsService.groups) {
        for (const editor of group.editors) {
          if (editor instanceof SessionEditorInput && editor.sessionId === sessionId) return editor;
        }
      }
      return undefined;
    }

    return {
      /**
       * Open this session's tab, or focus it - **and `kind` is honoured either way.**
       *
       * The distinction that matters is between naming a view and not naming
       * one. A caller that names one is asking for it, so a tab already open is
       * pointed at it rather than merely focused; a caller that names none - the
       * chat list, `AppShell`'s active-session effect, everything that just wants
       * the conversation on screen - leaves the view alone, because otherwise
       * clicking a conversation would drag a reader out of the terminal they were
       * working in and back to the transcript.
       *
       * `kind` still cannot open a second tab: it is not identity.
       */
      async openSession(sessionId, kind, replaceDraft) {
        await whenEditorPartVisible();
        const previousDrafts = replaceDraft ? groupsService.groups.map((group) => ({
          group,
          editors: group.editors.filter((editor) => {
            if (!(editor instanceof SessionEditorInput) || editor.sessionId === sessionId) return false;
            const draft = draftPaneMachineId(editor.sessionId);
            return draft !== undefined && !draft.startsWith(FORK_DRAFT_PREFIX);
          }),
        })) : [];
        const existing = findInput(sessionId);
        if (existing !== undefined && kind !== undefined) {
          existing.view = kind;
          showSessionView(sessionId, kind);
        }
        await editorService.openEditor(
          existing ?? track(new SessionEditorInput(sessionId, kind ?? DEFAULT_SESSION_VIEW_KIND)),
          { pinned: true },
        );
        for (const { group, editors } of previousDrafts) {
          if (editors.length > 0) await group.closeEditors(editors.filter((editor) => group.editors.includes(editor)));
        }
      },
      async closeSession(sessionId) {
        for (const group of groupsService.groups) {
          const matching = group.editors.filter(
            (editor) => editor instanceof SessionEditorInput && editor.sessionId === sessionId,
          );
          if (matching.length > 0) await group.closeEditors(matching);
        }
      },
      activeSessionId() {
        const active = editorService.activeEditor;
        return active instanceof SessionEditorInput ? active.sessionId : undefined;
      },
      onDidChangeActiveSession(listener) {
        return editorService.onDidActiveEditorChange(() => {
          const active = editorService.activeEditor;
          listener(active instanceof SessionEditorInput ? active.sessionId : undefined);
        });
      },
      onDidCloseSession(listener) {
        closeListeners.add(listener);
        return { dispose() { closeListeners.delete(listener); } };
      },
      // Dirty state belongs to the session's tab, which is now its only one - the
      // composer draft it stands for lives in the chat view of that same tab.
      setSessionDirty(sessionId, dirty) {
        findInput(sessionId)?.setDirty(dirty);
      },
      isSessionDirty(sessionId) {
        return findInput(sessionId)?.isDirty() ?? false;
      },
      dispose() {
        // The markdown editor's and the previewer's registrations are in this list too: they
        // were pushed there as they resolved, so that a failed start could release them.
        releaseRegistrations();
        api = undefined;
      },
    };
  })().catch((err: unknown) => {
    // Not cached. `??=` on a rejected promise makes every later `openSessionEditor` and every
    // `activeSessionEditorId` reject with the first failure forever - so a workbench that failed
    // here could never open a session tab again, retry or no retry.
    api = undefined;
    throw err;
  });
  return api;
}

/**
 * Open (or focus) this session's tab. Resolves once the editor is open.
 *
 * `kind` names a view to show; omitting it leaves whatever view the tab is on
 * alone. See `openSession`.
 */
export async function openSessionEditor(sessionId: string, kind?: SessionViewKind): Promise<void> {
  await (await initSessionPanes()).openSession(sessionId, kind);
}

/** The session shown by the active editor, whichever of its views that tab is on. */
export async function activeSessionEditorId(): Promise<string | undefined> {
  return (await initSessionPanes()).activeSessionId();
}

/** Close every tab showing this session. Does **not** end the session. */
export async function closeSessionEditor(sessionId: string): Promise<void> {
  await (await initSessionPanes()).closeSession(sessionId);
}
