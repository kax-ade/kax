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
import { isWorkbenchStarted } from "./host.js";
import { addPortal, type PortalHandle } from "./portals.js";

/** Stable across releases: it is persisted inside the editor-part layout. */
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
 */
const SESSION_RESOURCE_GLOB = `${SESSION_SCHEME}:/**`;

/** Serializer payload version, so an old layout can be rejected rather than misread. */
export const SERIALIZED_VERSION = 1;

interface SerializedSessionEditor {
  v: number;
  sessionId: string;
}

/** The serializer's write half, exported so its round trip can be tested. */
export function serializeSessionPayload(sessionId: string): string | undefined {
  if (!sessionId) return undefined;
  const payload: SerializedSessionEditor = { v: SERIALIZED_VERSION, sessionId };
  return JSON.stringify(payload);
}

/**
 * The serializer's read half. **The rollback contract lives here** (design doc
 * section 13): a build that reads a payload it does not understand must decline
 * it, not guess.
 *
 * The case that motivates it is a downgrade. VS Code's editor-part memento
 * outlives a `git revert` - reverting code does not revert IndexedDB - so an
 * older build will be handed payloads a newer one wrote. Returning `undefined`
 * makes the editor part drop that one editor and restore the rest, which is the
 * only failure mode here that is neither data loss nor a broken window: a
 * *thrown* deserializer takes the whole restore with it, and a *guessed* one
 * reopens a tab whose meaning has changed.
 *
 * Every rejection is silent by design. There is no user-actionable difference
 * between "this tab was written by a version I do not know" and "this tab's
 * payload is corrupt", and a notification at startup for either would be noise.
 */
export function parseSessionPayload(raw: string): string | undefined {
  try {
    const payload = JSON.parse(raw) as Partial<SerializedSessionEditor>;
    if (payload.v !== SERIALIZED_VERSION) return undefined;
    if (typeof payload.sessionId !== "string" || !payload.sessionId) return undefined;
    return payload.sessionId;
  } catch {
    return undefined;
  }
}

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
  isDirty(): boolean;
  setDirty(dirty: boolean): void;
  refreshLabel(): void;
}

interface PaneEntry {
  sessionId: string;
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

function body(sessionId: string): ReactNode {
  return <SessionPanel sessionId={sessionId} />;
}

/**
 * `cadre-session:/<sessionId>`.
 *
 * The id goes in the **path**, not the authority: `URI.toString()` lower-cases an
 * authority, so a session id with upper-case characters would not survive the
 * round trip through the untyped form, and the reopened tab would address a
 * session that does not exist. A path segment is preserved verbatim (and
 * percent-encoded where it has to be).
 */
export function sessionResource(sessionId: string): URI {
  return URI.from({ scheme: SESSION_SCHEME, path: `/${sessionId}` });
}

/**
 * The session a `cadre-session:` resource names, or undefined for anything else.
 *
 * Strict about the *shape*, not just the scheme, and that is the point.
 * `globMatchesResource` matches on `${scheme}:${path}` alone - authority, query
 * and fragment are not part of the comparison - so `cadre-session://host/s-1`
 * and `cadre-session:/s-1?v=2` would both reach this resolver and, on a laxer
 * reading, both alias session `s-1`. Two resources that are not equal must not
 * name one editor: the editor part de-duplicates by input, so aliases produce
 * two tabs for one session. Only the canonical form {@link sessionResource}
 * emits is accepted; everything else is somebody else's problem, or nobody's.
 */
export function sessionIdFromResource(resource: URI): string | undefined {
  if (resource.scheme !== SESSION_SCHEME) return undefined;
  if (resource.authority || resource.query || resource.fragment) return undefined;
  // The leading slash is required, not stripped opportunistically: `URI.parse`
  // reads `cadre-session:s-1` as an opaque path with no slash, which is a
  // *different* resource string for the same id.
  if (!resource.path.startsWith("/")) return undefined;
  const id = resource.path.slice(1);
  if (!id || id.includes("/")) return undefined;
  return id;
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

interface SessionPaneApi {
  openSession(sessionId: string): Promise<void>;
  closeSession(sessionId: string): Promise<void>;
  /** The session shown by the active editor, if the active editor is a session. */
  activeSessionId(): string | undefined;
  onDidChangeActiveSession(listener: (sessionId: string | undefined) => void): Disposable;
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
  setSessionDirty: () => {},
  isSessionDirty: () => false,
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
  api ??= (async () => {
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
     * Carries a `sessionId` and a `cadre-session:` resource that is **identity,
     * not storage** (see {@link SESSION_SCHEME}). `matches()` and `typeId` are
     * what let the editor part de-duplicate tabs and restore them - without a
     * stable `typeId` the restored tab comes back as an unknown editor.
     */
    class SessionEditorInput extends SimpleEditorInput implements SessionInputLike {
      static readonly ID = SESSION_EDITOR_TYPE_ID;

      constructor(readonly sessionId: string) {
        super(sessionResource(sessionId));
        this.closeHandler = {
          // Closing a session tab is not destructive (the agent keeps running),
          // so there is nothing to confirm unless the input was marked dirty.
          showConfirm: () => this.isDirty(),
          confirm: async () => {
            confirmations.push(this.sessionId);
            return ConfirmResult.DONT_SAVE;
          },
        };
        this.setName(labelSource(sessionId) ?? sessionId);
      }

      get typeId(): string {
        return SessionEditorInput.ID;
      }

      override getName(): string {
        return labelSource(this.sessionId) ?? this.sessionId;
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
        this.setName(labelSource(this.sessionId) ?? this.sessionId);
      }

      override matches(other: unknown): boolean {
        if (other === this) return true;
        return other instanceof SessionEditorInput && other.sessionId === this.sessionId;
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
        const sessionId = (input as SessionEditorInput).sessionId;
        const host = this.host;
        if (!host) return;
        host.setAttribute("data-session-id", sessionId);
        const entry = panes.get(this);
        if (entry) {
          // Reuse: retarget the existing portal instead of remounting, so the
          // pane cannot keep showing the previous session.
          entry.sessionId = sessionId;
          entry.portal.update(body(sessionId));
        } else {
          panes.set(this, { sessionId, portal: addPortal(host, body(sessionId)) });
        }
      }

      override clearInput(): void {
        this.unmount();
        this.host?.removeAttribute("data-session-id");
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

      override focus(): void {
        super.focus();
        this.host?.querySelector<HTMLElement>("textarea, input, [tabindex]")?.focus();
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
        { canSupportResource: (resource: URI) => sessionIdFromResource(resource) !== undefined },
        {
          createEditorInput: ({ resource }: { resource: URI }) => {
            const sessionId = sessionIdFromResource(resource);
            if (!sessionId) throw new Error(`not a session resource: ${resource.toString()}`);
            // Reuse the live input when the session is already open somewhere:
            // a second instance would be a second tab for one session.
            return { editor: findInput(sessionId) ?? track(new SessionEditorInput(sessionId)) };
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
            return serializeSessionPayload((editor as SessionEditorInput).sessionId);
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
           * the opposite answer - see {@link parseSessionPayload}.
           */
          deserialize(_instantiationService: unknown, raw: string) {
            const sessionId = parseSessionPayload(raw);
            return sessionId ? track(new SessionEditorInput(sessionId)) : undefined;
          }
        } as unknown as Parameters<typeof registerEditorSerializer>[1],
      ),
    ];

    function track(input: SessionEditorInput): SessionEditorInput {
      openInputs.add(input);
      input.onWillDispose(() => openInputs.delete(input));
      return input;
    }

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

    function findInput(sessionId: string): SessionEditorInput | undefined {
      for (const group of groupsService.groups) {
        for (const editor of group.editors) {
          if (editor instanceof SessionEditorInput && editor.sessionId === sessionId) return editor;
        }
      }
      return undefined;
    }

    return {
      async openSession(sessionId) {
        await whenEditorPartVisible();
        const existing = findInput(sessionId);
        await editorService.openEditor(existing ?? track(new SessionEditorInput(sessionId)), { pinned: true });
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
      setSessionDirty(sessionId, dirty) {
        findInput(sessionId)?.setDirty(dirty);
      },
      isSessionDirty(sessionId) {
        return findInput(sessionId)?.isDirty() ?? false;
      },
      dispose() {
        for (const registration of registrations) registration.dispose();
        api = undefined;
      },
    };
  })();
  return api;
}

/** Open (or focus) a session tab. Resolves once the editor is open. */
export async function openSessionEditor(sessionId: string): Promise<void> {
  await (await initSessionPanes()).openSession(sessionId);
}

/** Close every tab showing this session. Does **not** end the session. */
export async function closeSessionEditor(sessionId: string): Promise<void> {
  await (await initSessionPanes()).closeSession(sessionId);
}
