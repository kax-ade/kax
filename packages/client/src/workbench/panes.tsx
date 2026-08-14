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
import { COMPOSER_FOCUS_ATTR } from "../components/transcript/Transcript.js";
import { TERMINAL_FOCUS_ATTR } from "../components/terminal/ptyStream.js";
import { CADRE_SCHEME, toCadreUri } from "./fsProvider.js";
import { isWorkbenchStarted } from "./host.js";
import {
  countLeaves,
  normalizeGeometry,
  tabIdentity,
  toGroupLayout,
  validateSnapshot,
  LAYOUT_SNAPSHOT_VERSION,
  type LayoutSnapshot,
  type SnapshotGroup,
  type TabRecord,
} from "./layoutSnapshot.js";
import { registerMarkdownEditor } from "./markdownPane.js";
import { reportWorkbenchProblem } from "./problems.js";
import { addPortal, type PortalHandle } from "./portals.js";
import {
  DEFAULT_SESSION_VIEW_KIND,
  deserializeSessionEditor,
  isSessionViewKind,
  serializeSessionEditor,
  sessionEditorLabel,
  sessionEditorMatches,
  type SessionEditorRef,
  type SessionViewKind,
} from "./sessionEditorInput.js";

/**
 * Stable across releases: it is persisted inside the editor-part layout.
 *
 * One type id for every kind, with the kind carried inside the input. A type id
 * per kind would need its own pane and serializer registration each, for no gain.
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
 * `**` spans separators, so it keeps matching now that the path carries a view
 * kind as well as a session id (`cadre-session:/chat/s-1`).
 */
const SESSION_RESOURCE_GLOB = `${SESSION_SCHEME}:/**`;

/** `GroupsOrder.GRID_APPEARANCE` — grid order == DFS order of the layout tree (spec §3). */
const GRID_APPEARANCE = 2;

// ---------------------------------------------------------------------------
// Injected app knowledge
// ---------------------------------------------------------------------------

type LabelSource = (sessionId: string) => string | undefined;

let labelSource: LabelSource = () => undefined;

/**
 * Supply tab titles. Injected rather than imported so this module never reaches
 * the store (and so the scenarios page can supply its own).
 */
export function setSessionLabelSource(source: LabelSource): void {
  labelSource = source;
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
  readonly kind: SessionViewKind;
  isDirty(): boolean;
  setDirty(dirty: boolean): void;
  refreshLabel(): void;
}

interface PaneEntry {
  sessionId: string;
  kind: SessionViewKind;
  portal: PortalHandle;
}

/** Live panes, keyed by pane identity (one entry per pane, i.e. per group). */
const panes = new Map<object, PaneEntry>();

/** The open inputs, so labels can be refreshed and tabs found by session. */
const openInputs = new Set<SessionInputLike>();

/** Test/inspection seam: which sessions are mounted, and how many times each. */
export function mountedSessionPanes(): string[] {
  return [...panes.values()].map((entry) => entry.sessionId);
}

export function refreshSessionLabels(): void {
  for (const input of openInputs) input.refreshLabel();
}

function body(sessionId: string, kind: SessionViewKind): ReactNode {
  return (
    <SessionPanel
      sessionId={sessionId}
      kind={kind}
      // Reported, because the alternative is the shape of this defect: "Open diff" is a button, and
      // a rejected `openSessionEditor` left it doing nothing and saying nothing.
      onOpenView={(next) => {
        void openSessionEditor(sessionId, next).catch((error: unknown) => {
          reportWorkbenchProblem(`Could not open the ${next} view`, error);
        });
      }}
    />
  );
}

/**
 * `cadre-session:/<kind>/<sessionId>`.
 *
 * Two things are being satisfied at once, and neither is optional.
 *
 * The id goes in the **path**, not the authority: `URI.toString()` lower-cases an
 * authority, so a session id with upper-case characters would not survive the
 * round trip through the untyped form, and the reopened tab would address a
 * session that does not exist. A path segment is preserved verbatim (and
 * percent-encoded where it has to be).
 *
 * The **kind** is in the path too, because a session may now be open as several
 * tabs at once and a resource is an editor's identity. One URI for a transcript
 * and its diff would make them the same editor to `matches()`, to the editor
 * resolver and to reopen-closed-editor - so the diff tab could never be opened
 * beside the transcript, and Ctrl+Shift+T would guess which one it was.
 *
 * Kind **first**, which is the non-obvious half. The kind is a closed set of
 * known tokens, so "first segment is the kind, everything after it is the id"
 * parses without ambiguity even for an id containing a `/`; id-first would let
 * such an id swallow the kind segment. Query or fragment would have been the
 * other option and are the worse one: `globMatchesResource` compares
 * `${scheme}:${path}` only, so a kind held outside the path is invisible to the
 * registration that has to route it.
 */
export function sessionResource(ref: SessionEditorRef): URI {
  return URI.from({ scheme: SESSION_SCHEME, path: `/${ref.kind}/${ref.sessionId}` });
}

/**
 * The tab icon for a session, as a **codicon id**, because a session is not a file.
 *
 * Nothing needed this while no file icon theme was registered: with the theme
 * off, `EditorInput.getIcon()` returning nothing left the tab bare and so did
 * everything else. With Seti on, `getIconClasses` falls back to the *resource* -
 * `cadre-session:/chat/<id>` - and an extensionless path resolves to Seti's
 * `_default` glyph, so every transcript tab would wear a generic text-file icon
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
 */
export function sessionEditorIcon(kind: SessionViewKind): { id: string } {
  if (kind === "diff") return { id: "diff" };
  if (kind === "terminal") return { id: "terminal" };
  return { id: "comment-discussion" };
}

/**
 * The session and kind a `cadre-session:` resource names, or undefined for
 * anything else.
 *
 * Strict about the *shape*, not just the scheme, and that is the point.
 * `globMatchesResource` matches on `${scheme}:${path}` alone - authority, query
 * and fragment are not part of the comparison - so `cadre-session://host/chat/s-1`
 * and `cadre-session:/chat/s-1?v=2` would both reach this resolver and, on a
 * laxer reading, both alias one tab. Two resources that are not equal must not
 * name one editor: the editor part de-duplicates by input, so aliases produce
 * two tabs for one session. Only the canonical form {@link sessionResource}
 * emits is accepted; everything else is somebody else's problem, or nobody's.
 *
 * That includes the **pre-kind** form `cadre-session:/<sessionId>`, which an
 * earlier build emitted. Accepting it as a chat tab would reintroduce exactly
 * the aliasing above, and it buys nothing: the URI is derived from the input at
 * construction and never read back from disk. The state that *does* outlive a
 * build is the serializer payload, and that one migrates - see
 * {@link deserializeSessionEditor}.
 */
export function sessionRefFromResource(resource: URI): SessionEditorRef | undefined {
  if (resource.scheme !== SESSION_SCHEME) return undefined;
  if (resource.authority || resource.query || resource.fragment) return undefined;
  // The leading slash is required, not stripped opportunistically: `URI.parse`
  // reads `cadre-session:chat/s-1` as an opaque path with no slash, which is a
  // *different* resource string for the same tab.
  if (!resource.path.startsWith("/")) return undefined;
  const separator = resource.path.indexOf("/", 1);
  if (separator < 0) return undefined;
  const kind = resource.path.slice(1, separator);
  const sessionId = resource.path.slice(separator + 1);
  if (!isSessionViewKind(kind) || !sessionId) return undefined;
  return { sessionId, kind };
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

/** Answered by the store — the layout layer has no roster (spec §6.5). */
export interface RestoreGuards {
  canShowSession(sessionId: string): boolean;
  canShowFile(machineId: string): boolean;
}

interface SessionPaneApi {
  openSession(sessionId: string, kind?: SessionViewKind): Promise<void>;
  /** Closes every kind of tab for this session. Does not end the session. */
  closeSession(sessionId: string): Promise<void>;
  /** The session shown by the active editor, if the active editor is a session. */
  activeSessionId(): string | undefined;
  onDidChangeActiveSession(listener: (sessionId: string | undefined) => void): Disposable;
  /** Test seam: set the dirty flag of an open session input. */
  setSessionDirty(sessionId: string, dirty: boolean): void;
  isSessionDirty(sessionId: string): boolean;
  /**
   * Serialize the current editor area. `"empty"` when the part has no groups
   * (nothing to save); `"failed"` when an arrangement exists but could not be
   * serialized (null geometry, leaf/group mismatch, validation failure) — the
   * caller must NOT tear the area down, because nothing was saved.
   *
   * A *successful* capture leaves a maximized group un-maximized: reading sizes
   * requires the grid un-maximized, and callers run capture immediately before
   * tearing the area down anyway (spec §6 step 2). Only a failed capture
   * restores the maximize state.
   */
  captureLayout(): Promise<LayoutSnapshot | "empty" | "failed">;
  /**
   * Rebuild the editor area from a snapshot. `guards` are answered by the store —
   * this layer has no roster. Returns what went latent and whether geometry fell
   * back flat (spec §6.5/§7).
   *
   * Latent entries are retried on every restore: each `snapshot.latent` tab
   * that is not also listed in a group (those were just attempted) is opened
   * into the active group, inactive — a tab leaves latent only by restoring
   * successfully somewhere (spec §7), and this is the somewhere. Failures
   * rejoin the report's latent list like any group-tab failure.
   */
  restoreLayout(
    snapshot: LayoutSnapshot,
    guards: RestoreGuards,
  ): Promise<{ latent: TabRecord[]; degradedFlat: boolean }>;
  /** True when every editor closed — the platform close is vetoable (e.g. a dirty-file prompt). */
  closeAllEditors(): Promise<boolean>;
  hasDirtyEditors(): boolean;
  /** True when everything saved. */
  saveAllEditors(): Promise<boolean>;
  dispose(): void;
}

let api: Promise<SessionPaneApi> | undefined;

const INERT: SessionPaneApi = {
  openSession: async () => {},
  closeSession: async () => {},
  activeSessionId: () => undefined,
  onDidChangeActiveSession: () => ({ dispose() {} }),
  setSessionDirty: () => {},
  isSessionDirty: () => false,
  captureLayout: async () => "empty" as const,
  restoreLayout: async () => ({ latent: [], degradedFlat: false }),
  closeAllEditors: async () => true,
  hasDirtyEditors: () => false,
  saveAllEditors: async () => true,
  dispose: () => {},
};

/**
 * Register the session editor pane, its input type and its serializer.
 *
 * Must run after `initialize()`; without a workbench it resolves to an inert API
 * rather than importing the service graph, which is what lets `AppShell` call
 * `openSessionEditor` unconditionally and still render in a jsdom unit test.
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
    ] = await Promise.all([
      import("@codingame/monaco-vscode-views-service-override"),
      import("@codingame/monaco-vscode-api"),
    ]);

    /**
     * Carries a `sessionId`, a view `kind`, and a `cadre-session:` resource that
     * is **identity, not storage** (see {@link SESSION_SCHEME}). `matches()` and
     * `typeId` are what let the editor part de-duplicate tabs and restore them -
     * without a stable `typeId` the restored tab comes back as an unknown editor.
     *
     * The resource is derived from *both* fields, so it agrees with `matches()`
     * by construction: two inputs are the same editor exactly when they address
     * the same resource. Anything less and the input-keyed and resource-keyed
     * halves of the workbench would disagree about how many tabs exist.
     */
    class SessionEditorInput extends SimpleEditorInput implements SessionInputLike {
      static readonly ID = SESSION_EDITOR_TYPE_ID;

      constructor(
        readonly sessionId: string,
        readonly kind: SessionViewKind = DEFAULT_SESSION_VIEW_KIND,
      ) {
        super(sessionResource({ sessionId, kind }));
        this.closeHandler = {
          // Closing a session tab is not destructive (the agent keeps running),
          // so there is nothing to confirm unless the input was marked dirty.
          showConfirm: () => this.isDirty(),
          confirm: async () => {
            confirmations.push(this.sessionId);
            return ConfirmResult.DONT_SAVE;
          },
        };
        this.setName(this.composeName());
      }

      get typeId(): string {
        return SessionEditorInput.ID;
      }

      /** Suffixed by kind, so two tabs for one session are distinguishable. */
      private composeName(): string {
        return sessionEditorLabel(labelSource(this.sessionId) ?? this.sessionId, this.kind);
      }

      override getName(): string {
        return this.composeName();
      }

      /** See {@link sessionEditorIcon}: opts the tab out of the file icon theme. */
      override getIcon() {
        return sessionEditorIcon(this.kind);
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
        this.setName(this.composeName());
      }

      override matches(other: unknown): boolean {
        if (other === this) return true;
        return (
          other instanceof SessionEditorInput &&
          sessionEditorMatches(
            { sessionId: this.sessionId, kind: this.kind },
            { sessionId: other.sessionId, kind: other.kind },
          )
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
        const kind = typed.kind;
        const host = this.host;
        if (!host) return;
        host.setAttribute("data-session-id", sessionId);
        host.setAttribute("data-session-kind", kind);
        const entry = panes.get(this);
        if (entry) {
          // Reuse: retarget the existing portal instead of remounting, so the
          // pane cannot keep showing the previous session or the previous kind.
          entry.sessionId = sessionId;
          entry.kind = kind;
          entry.portal.update(body(sessionId, kind));
        } else {
          panes.set(this, { sessionId, kind, portal: addPortal(host, body(sessionId, kind)) });
        }
      }

      override clearInput(): void {
        this.unmount();
        this.host?.removeAttribute("data-session-id");
        this.host?.removeAttribute("data-session-kind");
        super.clearInput();
      }

      override layout(dimension: { width: number; height: number }): void {
        if (!this.host) return;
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
       * **The terminal arm is not independently falsifiable, and this says so on purpose.** Measured:
       * drop `TERMINAL_FOCUS_ATTR` from the selector and the whole suite stays green, because
       * `TerminalView` focuses itself when its terminal becomes ready and the browser keeps that focus
       * across a tab switch - remove *both* and `e2e/app-boot.spec.ts` fails. It is kept because this
       * is the only path that covers a pane whose terminal already existed when the tab was activated
       * (a restored layout, where the view's own focus ran while the pane was hidden and declined),
       * and the fact is recorded so nobody reads a passing suite as evidence that this line is
       * load-bearing on its own, or deletes it believing the tests would object. `engine.ts` carries
       * the same note about the same kind of pair.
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

    const registrations = [
      registerEditorPane(SESSION_EDITOR_TYPE_ID, "Session", SessionEditorPane, [SessionEditorInput]),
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
            // Reuse the live input when this tab is already open somewhere: a
            // second instance would be a second tab for one session *and kind*.
            // Keyed by both, so reopening a closed diff cannot land on the chat.
            return {
              editor: findInput(ref.sessionId, ref.kind) ?? track(new SessionEditorInput(ref.sessionId, ref.kind)),
            };
          },
        } as unknown as Parameters<typeof registerEditor>[3],
      ),
      registerEditorSerializer(
        SESSION_EDITOR_TYPE_ID,
        // Cast: the serializer's `deserialize` is declared to return `EditorInput`,
        // a class this module cannot name statically without an eager VS Code
        // import. It returns a `SessionEditorInput`, which *is* one.
        class {
          canSerialize(): boolean {
            return true;
          }
          serialize(editor: unknown): string | undefined {
            const input = editor as SessionEditorInput;
            return serializeSessionEditor({ sessionId: input.sessionId, kind: input.kind });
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

    function track(input: SessionEditorInput): SessionEditorInput {
      openInputs.add(input);
      input.onWillDispose(() => openInputs.delete(input));
      return input;
    }

    const markdownEditor = await markdownReady;
    const editorService = await getService(IEditorService);
    const groupsService = await getService(IEditorGroupsService);
    // The editor part restores its persisted layout during `initialize`; opening
    // before that finishes races the restore.
    await groupsService.mainPart.whenRestored;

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

    function findInput(sessionId: string, kind: SessionViewKind): SessionEditorInput | undefined {
      for (const group of groupsService.groups) {
        for (const editor of group.editors) {
          if (editor instanceof SessionEditorInput && editor.sessionId === sessionId && editor.kind === kind) {
            return editor;
          }
        }
      }
      return undefined;
    }

    return {
      async openSession(sessionId, kind = DEFAULT_SESSION_VIEW_KIND) {
        await whenEditorPartVisible();
        const existing = findInput(sessionId, kind);
        await editorService.openEditor(existing ?? track(new SessionEditorInput(sessionId, kind)), { pinned: true });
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
      // Dirty state belongs to the transcript tab; a diff tab has nothing to save.
      setSessionDirty(sessionId, dirty) {
        findInput(sessionId, DEFAULT_SESSION_VIEW_KIND)?.setDirty(dirty);
      },
      isSessionDirty(sessionId) {
        return findInput(sessionId, DEFAULT_SESSION_VIEW_KIND)?.isDirty() ?? false;
      },
      async captureLayout() {
        const part = groupsService.mainPart;
        // Maximize is state, not geometry — but reading sizes requires the grid
        // un-maximized, and capture runs right before the area is torn down
        // anyway (spec §6 step 2), so a momentary toggle is invisible.
        let maximizedGroup: number | null = null;
        const ordered = () => groupsService.getGroups(GRID_APPEARANCE);
        if (part.hasMaximizedGroup()) {
          maximizedGroup = ordered().indexOf(groupsService.activeGroup);
          part.toggleMaximizeGroup();
        }
        // Every failed exit goes through here: a failed capture must not leave
        // the momentary un-maximize behind — outside the teardown path this
        // call has no license to change the UI. `"failed"` is distinct from
        // `"empty"` so the caller can tell "nothing to save" from "an
        // arrangement exists but was not saved" and abort the teardown.
        const bail = (): "failed" => {
          if (maximizedGroup !== null) part.toggleMaximizeGroup();
          return "failed";
        };
        const geometry = normalizeGeometry(groupsService.getLayout());
        const groups = ordered();
        if (groups.length === 0) return "empty"; // no groups: nothing to capture, nothing to lose
        if (geometry === null || countLeaves(geometry.nodes) !== groups.length) {
          return bail();
        }

        const snapshotGroups: SnapshotGroup[] = groups.map((group) => {
          const tabs: TabRecord[] = [];
          // In *filtered* coordinates: `tabs` skips editors, so an index into
          // `group.editors` would point at the wrong tab once anything before
          // the active editor was skipped.
          let active = 0;
          for (const editor of group.editors) {
            if (editor instanceof SessionEditorInput) {
              tabs.push({ kind: "session", sessionId: editor.sessionId, view: editor.kind });
            } else if (editor.resource?.scheme === CADRE_SCHEME && editor.resource.authority) {
              tabs.push({
                kind: "file",
                machineId: editor.resource.authority,
                path: editor.resource.path,
                pinned: group.isPinned(editor),
              });
            } else {
              // Anything else (untitled, one-off previews) is deliberately not captured.
              continue;
            }
            if (editor === group.activeEditor) active = tabs.length - 1;
          }
          return { tabs, active };
        });

        const container = part.contentDimension;
        const snapshot: LayoutSnapshot = {
          v: LAYOUT_SNAPSHOT_VERSION,
          savedAt: new Date().toISOString(),
          viewport: { w: container?.width ?? 0, h: container?.height ?? 0 },
          geometry,
          maximizedGroup,
          groups: snapshotGroups,
          activeGroup: Math.max(0, ordered().indexOf(groupsService.activeGroup)),
          latent: [],
        };
        // Own output through the read-path validator: a snapshot the next read
        // would drop silently must fail here, not persist (spec §3/§7).
        return validateSnapshot(snapshot).kind === "ok" ? snapshot : bail();
      },
      async restoreLayout(snapshot, guards) {
        await whenEditorPartVisible();
        const latent: TabRecord[] = [];
        let degradedFlat = false;
        try {
          groupsService.applyLayout(toGroupLayout(snapshot.geometry));
        } catch (err) {
          degradedFlat = true; // spec §6 step 5: flat fallback, never a failed switch
          console.warn("[cadre] layout restore: applyLayout failed, falling back flat", err);
        }
        const groups = groupsService.getGroups(GRID_APPEARANCE);

        // spec §7: a tab that cannot be shown goes latent, never fails the restore.
        const tryOrLatent = async (tab: TabRecord, open: () => Promise<unknown>): Promise<void> => {
          try {
            await open();
          } catch (err) {
            latent.push(tab);
            console.warn("[cadre] layout restore: tab could not open, going latent", err);
          }
        };

        const openTab = async (tab: TabRecord, groupIndex: number, makeActive: boolean): Promise<void> => {
          const target = degradedFlat ? groupsService.activeGroup : (groups[groupIndex] ?? groupsService.activeGroup);
          const options = { pinned: true, inactive: !makeActive, preserveFocus: true };
          // Narrowed by field type, not presence: a wrong-typed field routes to
          // the opaque arm below instead of flowing a non-string into a URI.
          const fields = tab as { sessionId?: unknown; view?: unknown; machineId?: unknown; path?: unknown };
          if (tab.kind === "session" && typeof fields.sessionId === "string") {
            const sessionId = fields.sessionId;
            if (!guards.canShowSession(sessionId)) {
              latent.push(tab);
              return;
            }
            // An unknown `view` is a newer build's record. Coercing it to chat
            // would have the next capture rewrite the record as view:"chat" —
            // silent forward-compat loss. Latent instead, preserved opaquely
            // exactly like an unknown kind (spec §7).
            if (!isSessionViewKind(fields.view)) {
              latent.push(tab);
              return;
            }
            const kind = fields.view;
            const existing = findInput(sessionId, kind);
            await tryOrLatent(tab, () =>
              target.openEditor(existing ?? track(new SessionEditorInput(sessionId, kind)), options),
            );
            return;
          }
          if (tab.kind === "file" && typeof fields.machineId === "string" && typeof fields.path === "string") {
            const { machineId, path } = fields;
            if (!guards.canShowFile(machineId)) {
              latent.push(tab);
              return;
            }
            await tryOrLatent(tab, () =>
              editorService.openEditor({ resource: toCadreUri(machineId, path), options }, target.id),
            );
            return;
          }
          latent.push(tab); // opaque / unknown kind: preserved, never parsed (spec §7)
        };

        for (let g = 0; g < snapshot.groups.length; g += 1) {
          const group = snapshot.groups[g]!;
          for (let t = 0; t < group.tabs.length; t += 1) {
            // `group.active` past the tabs range (validator only bounds it below)
            // simply never equals `t`: no tab marked active, never a crash.
            const makeActive = g === snapshot.activeGroup && t === group.active;
            await openTab(group.tabs[t]!, g, makeActive);
          }
        }

        // spec §7: a tab leaves latent only by restoring successfully somewhere
        // — so every restore retries the latent list, or a stranded entry would
        // never be attempted again. Entries also listed in a group were just
        // attempted above (successes are on screen, failures already in the
        // report), so only latent-only entries are tried here, into the active
        // group, inactive. A failure rejoins the report's latent list like any
        // group-tab failure; a success is on screen, and the next capture's
        // mergeLatent drops it from the bucket — closing the lifecycle.
        const inGroups = new Set(snapshot.groups.flatMap((group) => group.tabs.map(tabIdentity)));
        for (const tab of snapshot.latent) {
          if (inGroups.has(tabIdentity(tab))) continue;
          await openTab(tab, snapshot.activeGroup, false);
        }

        const activeTarget = groups[snapshot.activeGroup];
        if (!degradedFlat && activeTarget) groupsService.activateGroup(activeTarget);
        if (!degradedFlat && snapshot.maximizedGroup !== null) {
          const toMaximize = groups[snapshot.maximizedGroup];
          if (toMaximize && !groupsService.mainPart.hasMaximizedGroup()) {
            groupsService.toggleMaximizeGroup(toMaximize);
          }
        }
        return { latent, degradedFlat };
      },
      async closeAllEditors() {
        // The group-level close returns whether it completed — a veto (dirty-file
        // prompt answered "cancel") leaves tabs alive. Report the AND so callers
        // can tell a clean teardown from a survivor instead of assuming success.
        let allClosed = true;
        for (const group of [...groupsService.groups]) {
          allClosed = (await group.closeAllEditors()) && allClosed;
        }
        return allClosed;
      },
      hasDirtyEditors() {
        return groupsService.groups.some((group) => group.editors.some((editor) => editor.isDirty()));
      },
      async saveAllEditors() {
        const result = await editorService.saveAll({ includeUntitled: false });
        return result.success === true;
      },
      dispose() {
        for (const registration of registrations) registration.dispose();
        markdownEditor.dispose();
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

/** Open (or focus) a session tab of the given kind. Resolves once the editor is open. */
export async function openSessionEditor(
  sessionId: string,
  kind: SessionViewKind = DEFAULT_SESSION_VIEW_KIND,
): Promise<void> {
  await (await initSessionPanes()).openSession(sessionId, kind);
}

/**
 * The session shown by the active editor, whatever kind of tab it is.
 *
 * Used to stop the active-session effect reopening a chat tab when the user has
 * just opened another kind of tab for the same session.
 */
export async function activeSessionEditorId(): Promise<string | undefined> {
  return (await initSessionPanes()).activeSessionId();
}

/** Close every tab showing this session. Does **not** end the session. */
export async function closeSessionEditor(sessionId: string): Promise<void> {
  await (await initSessionPanes()).closeSession(sessionId);
}

/**
 * Serialize the current editor area (spec §3). `"empty"` = no groups, nothing
 * to save; `"failed"` = an arrangement exists but could not be serialized —
 * the caller must not tear it down, because nothing was saved.
 *
 * A *successful* capture leaves a maximized group un-maximized — reading sizes
 * requires it, and capture is meant to run immediately before the area is torn
 * down (spec §6 step 2). Only a failed capture restores the maximize state.
 */
export async function captureWorkbenchLayout(): Promise<LayoutSnapshot | "empty" | "failed"> {
  return (await initSessionPanes()).captureLayout();
}

/**
 * Rebuild the editor area from a snapshot; returns latent tabs + degradation
 * (spec §7). Latent entries are retried into the active group — a tab leaves
 * latent only by restoring successfully somewhere.
 */
export async function restoreWorkbenchLayout(
  snapshot: LayoutSnapshot,
  guards: RestoreGuards,
): Promise<{ latent: TabRecord[]; degradedFlat: boolean }> {
  return (await initSessionPanes()).restoreLayout(snapshot, guards);
}

/** Close every editor in every group. Resolves `true` only if nothing vetoed the close. */
export async function closeAllWorkbenchEditors(): Promise<boolean> {
  return (await initSessionPanes()).closeAllEditors();
}

export async function workbenchHasDirtyEditors(): Promise<boolean> {
  return (await initSessionPanes()).hasDirtyEditors();
}

export async function saveAllWorkbenchEditors(): Promise<boolean> {
  return (await initSessionPanes()).saveAllEditors();
}
