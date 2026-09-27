/**
 * A subagent's transcript as an editor of its own kind.
 *
 * # Why a second editor type for something that is a session
 *
 * A subagent *is* a session (`docs/superpowers/specs/2026-09-02-subagents-design.md`), and
 * `SessionEditorInput` could show it. What it cannot do is show it **beside its parent** in buddy
 * mode: I1 says the left group holds exactly one session editor and the enforcement loop closes any
 * other, so a child opened as a session either evicts the parent or is closed itself. Buddy mode
 * decides role by scheme (`sessionIdOf` in `buddyLayout.workbench.ts`), so an input under a scheme of
 * its own is a *reference* to every rule there: it opens in the right group, it is remembered per
 * parent (I4), and it is never closed by the planner. Nothing in `buddyLayout.ts` learns a third
 * role; the child is a file as far as the layout is concerned.
 *
 * The other thing the scheme buys is that focusing the tab does **not** move `activeSessionId`.
 * `onDidChangeActiveSession` fires for `SessionEditorInput` only, so the parent stays the
 * conversation the window is about - its sidebar row lit, its turn lock in force - while a person
 * types into the child.
 *
 * # Shape
 *
 * `previewPane.tsx`'s four moves plus the resolver `panes.tsx` has: a `SimpleEditorInput` subclass
 * carrying the session id under `cadre-subagent:/<id>`, an `EditorPane` mounting `SessionPanel`
 * through `addPortal`, a serializer so an open subagent tab survives a reload, and a `registerEditor`
 * on the scheme so buddy mode's memory can reopen one from its resource (`openReference` goes through
 * `openEditor({ resource })`, which needs somewhere to resolve to).
 *
 * The body is the ordinary `SessionPanel`, which attaches on mount and detaches on unmount, so the
 * connection is subscribed to the child's events for exactly as long as its tab is open.
 */

import { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";
import { SessionPanel } from "../components/SessionPanel.js";
import { COMPOSER_FOCUS_ATTR } from "../components/transcript/Transcript.js";
import { TERMINAL_FOCUS_ATTR } from "../components/terminal/ptyStream.js";
import { isWorkbenchStarted } from "./host.js";
import { addPortal, type PortalHandle } from "./portals.js";
import { DEFAULT_SESSION_VIEW_KIND, type SessionViewKind } from "./sessionEditorInput.js";
import { editorTitle } from "../lib/tooltip.js";

interface Disposable {
  dispose(): void;
}

/** `cadre-subagent:/<sessionId>` - identity, never storage, exactly as `SESSION_SCHEME` is. */
export const SUBAGENT_SCHEME = "cadre-subagent";
export const SUBAGENT_EDITOR_TYPE_ID = "cadre.subagentEditor";
/** Scheme-confined for `SESSION_RESOURCE_GLOB`'s reason: a bare `*` would claim every resource. */
const SUBAGENT_RESOURCE_GLOB = `${SUBAGENT_SCHEME}:/**`;

/** The id goes in the path, not the authority, which `URI.toString()` would lower-case. */
export function subagentResource(sessionId: string): URI {
  return URI.from({ scheme: SUBAGENT_SCHEME, path: `/${sessionId}` });
}

/**
 * The session a `cadre-subagent:` resource names, or undefined for anything else.
 *
 * As strict about shape as `sessionRefFromResource`: only the canonical form is accepted, so two
 * spellings of one id cannot become two tabs.
 */
export function subagentRefFromResource(resource: URI): { sessionId: string } | undefined {
  if (resource.scheme !== SUBAGENT_SCHEME) return undefined;
  if (resource.authority || resource.query || resource.fragment) return undefined;
  if (!resource.path.startsWith("/")) return undefined;
  const sessionId = resource.path.slice(1);
  return sessionId ? { sessionId } : undefined;
}

/** The persisted tab, versioned so a payload this build cannot read is declined rather than guessed. */
export function serializeSubagentEditor(ref: { sessionId: string }): string {
  return JSON.stringify({ v: 1, sessionId: ref.sessionId });
}

export function deserializeSubagentEditor(raw: string): { sessionId: string } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const { v, sessionId } = parsed as { v?: unknown; sessionId?: unknown };
  if (v !== 1 || typeof sessionId !== "string" || sessionId === "") return undefined;
  return { sessionId };
}

// ---------------------------------------------------------------------------
// Labels, injected the way `panes.tsx` has them injected
// ---------------------------------------------------------------------------

type LabelSource = (sessionId: string) => string | undefined;

let labelSource: LabelSource = () => undefined;

interface SubagentInputLike extends Disposable {
  readonly sessionId: string;
  refreshLabel(): void;
}

const openInputs = new Set<SubagentInputLike>();

/**
 * Supply tab titles. `panes.tsx` forwards its own source here, so a subagent tab is named the way
 * its session row is and renamed on the same schedule - this module must not reach the store either.
 */
export function setSubagentLabelSource(source: LabelSource): void {
  labelSource = source;
  refreshSubagentLabels();
}

export function refreshSubagentLabels(): void {
  for (const input of openInputs) input.refreshLabel();
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

export interface SubagentPaneApi extends Disposable {
  /** Open this subagent's tab, or focus it. No group is named: buddy mode files it as a reference. */
  open(sessionId: string): Promise<void>;
}

const INERT: SubagentPaneApi = { open: async () => {}, dispose() {} };

let registration: Promise<SubagentPaneApi> | undefined;

/**
 * Register the subagent pane, its input, its resolver and its serializer.
 *
 * Called from `initSessionPanes()` beside `registerPreviewPane()`, on the same schedule and for the
 * same reason: the editor part restores its persisted layout on its own clock, and a serializer that
 * is not registered by then drops the tab silently. Memoised, and a rejection is not cached - see
 * the `.catch` at the bottom.
 */
export function registerSubagentPane(): Promise<SubagentPaneApi> {
  if (!isWorkbenchStarted()) return Promise.resolve(INERT);
  registration ??= (async (): Promise<SubagentPaneApi> => {
    const [
      { EditorPane, SimpleEditorInput, RegisteredEditorPriority, registerEditor, registerEditorPane, registerEditorSerializer },
      { getService, IEditorService, IEditorGroupsService },
    ] = await Promise.all([
      import("@codingame/monaco-vscode-views-service-override"),
      import("@codingame/monaco-vscode-api"),
    ]);

    class SubagentEditorInput extends SimpleEditorInput implements SubagentInputLike {
      static readonly ID = SUBAGENT_EDITOR_TYPE_ID;
      private lastLabel: string | undefined;

      constructor(readonly sessionId: string) {
        super(subagentResource(sessionId));
        this.refreshLabel();
      }

      get typeId(): string {
        return SubagentEditorInput.ID;
      }

      override getName(): string {
        return labelSource(this.sessionId) ?? this.sessionId;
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

      /** A conversation, not a file - opts the tab out of the file icon theme (see `sessionEditorIcon`). */
      override getIcon() {
        return { id: "type-hierarchy-sub" };
      }

      /** Compared first, for `SessionEditorInput.refreshLabel`'s reason: `setName` is not free. */
      refreshLabel(): void {
        const next = this.getName();
        if (next === this.lastLabel) return;
        this.lastLabel = next;
        this.setName(next);
      }

      override matches(other: unknown): boolean {
        return other === this || (other instanceof SubagentEditorInput && other.sessionId === this.sessionId);
      }

      override toUntyped() {
        return { resource: this.resource!, options: { override: SUBAGENT_EDITOR_TYPE_ID } };
      }
    }

    interface PaneEntry {
      sessionId: string;
      kind: SessionViewKind;
      portal: PortalHandle;
    }
    const panes = new Map<object, PaneEntry>();

    class SubagentEditorPane extends EditorPane {
      private host: HTMLElement | undefined;

      constructor(group: ConstructorParameters<typeof EditorPane>[1]) {
        super(SUBAGENT_EDITOR_TYPE_ID, group);
      }

      protected createEditor(parent: HTMLElement): void {
        const host = document.createElement("div");
        // Not `cadre-session-pane`: buddy mode's stylesheet reads that class as "the chat's group"
        // and hides the group's tabs, which here are the reference's close button. See `styles.css`.
        host.className = "cadre-subagent-pane";
        host.style.height = "100%";
        host.style.width = "100%";
        host.style.overflow = "hidden";
        host.setAttribute("data-cadre-subagent-pane", "");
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
        const sessionId = (input as SubagentEditorInput).sessionId;
        // A pane retargeted at another child starts on the chat, not on whatever view the last
        // child was left on - "I was looking at a terminal" is a fact about a conversation.
        this.render(sessionId, DEFAULT_SESSION_VIEW_KIND);
      }

      /**
       * The single path `setInput` and the in-pane view switch go through. No header slot is lent:
       * a reference tab keeps its tab strip, so the child's header renders inside the pane, where
       * `SessionPanel` puts it when handed no slot.
       */
      private render(sessionId: string, kind: SessionViewKind): void {
        const host = this.host;
        if (!host) return;
        host.setAttribute("data-session-id", sessionId);
        host.setAttribute("data-session-kind", kind);
        const onOpenView = (next: SessionViewKind): void => {
          if (panes.get(this)?.kind === next) return;
          this.render(sessionId, next);
        };
        const node = <SessionPanel sessionId={sessionId} kind={kind} onOpenView={onOpenView} />;
        const entry = panes.get(this);
        if (entry) {
          entry.sessionId = sessionId;
          entry.kind = kind;
          entry.portal.update(node);
        } else {
          panes.set(this, { sessionId, kind, portal: addPortal(host, node) });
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
        // A definite box, for the reason the session pane needs one: the transcript scrolls itself.
        this.host.style.width = `${dimension.width}px`;
        this.host.style.height = `${dimension.height}px`;
      }

      /** The composer or the terminal, opt-in by marker - see `SessionEditorPane.focus`. */
      override focus(): void {
        super.focus();
        this.host
          ?.querySelector<HTMLElement>(`[${COMPOSER_FOCUS_ATTR}], [${TERMINAL_FOCUS_ATTR}]`)
          ?.focus();
      }

      override dispose(): void {
        // Synchronous, and before `super.dispose()` removes the container - see `portals.tsx`.
        this.unmount();
        super.dispose();
      }

      private unmount(): void {
        const entry = panes.get(this);
        if (!entry) return;
        entry.portal.dispose();
        panes.delete(this);
      }
    }

    function track(input: SubagentEditorInput): SubagentEditorInput {
      openInputs.add(input);
      input.onWillDispose(() => openInputs.delete(input));
      return input;
    }

    /** The live input for a child already open somewhere, so a second open focuses rather than duplicates. */
    function findInput(groups: { readonly editors: readonly unknown[] }[], sessionId: string): SubagentEditorInput | undefined {
      for (const group of groups) {
        for (const editor of group.editors) {
          if (editor instanceof SubagentEditorInput && editor.sessionId === sessionId) return editor;
        }
      }
      return undefined;
    }

    const groupsService = await getService(IEditorGroupsService);
    const editorService = await getService(IEditorService);
    const groups = () => groupsService.groups as unknown as { readonly editors: readonly unknown[] }[];

    // Thunks, for `panes.tsx`'s reason: a literal would evaluate every registration before anything
    // could hold the first one's handle, and all three throw on a duplicate id.
    const registrations: Disposable[] = [];
    const pending: (() => Disposable)[] = [
      () => registerEditorPane(SUBAGENT_EDITOR_TYPE_ID, "Subagent", SubagentEditorPane, [SubagentEditorInput]),
      () =>
        registerEditor(
          SUBAGENT_RESOURCE_GLOB,
          {
            id: SUBAGENT_EDITOR_TYPE_ID,
            label: "Subagent",
            priority: {
              editor: RegisteredEditorPriority.exclusive,
              diff: RegisteredEditorPriority.exclusive,
              merge: RegisteredEditorPriority.exclusive,
            },
          },
          { canSupportResource: (resource: URI) => subagentRefFromResource(resource) !== undefined },
          {
            createEditorInput: ({ resource }: { resource: URI }) => {
              const ref = subagentRefFromResource(resource);
              if (!ref) throw new Error(`not a subagent resource: ${resource.toString()}`);
              return { editor: findInput(groups(), ref.sessionId) ?? track(new SubagentEditorInput(ref.sessionId)) };
            },
          } as unknown as Parameters<typeof registerEditor>[3],
        ),
      () =>
        registerEditorSerializer(
          SUBAGENT_EDITOR_TYPE_ID,
          class {
            canSerialize(): boolean {
              return true;
            }
            serialize(editor: unknown): string {
              return serializeSubagentEditor({ sessionId: (editor as SubagentEditorInput).sessionId });
            }
            /**
             * A child the daemon no longer lists still restores, for the session tab's reason: at
             * restore time "unknown" and "gone" are the same, and `SessionPanel` explains itself
             * once the roster proves which. A payload this build cannot read is declined.
             */
            deserialize(_instantiationService: unknown, raw: string) {
              const ref = deserializeSubagentEditor(raw);
              return ref ? track(new SubagentEditorInput(ref.sessionId)) : undefined;
            }
          } as unknown as Parameters<typeof registerEditorSerializer>[1],
        ),
    ];
    try {
      for (const register of pending) registrations.push(register());
    } catch (err) {
      for (const entry of registrations.splice(0)) entry.dispose();
      throw err;
    }

    return {
      async open(sessionId) {
        const existing = findInput(groups(), sessionId);
        // No group named: `directBuddyOpens` files a reference into the right column and makes the
        // column if it is not there. In workbench mode VS Code chooses, as for any file.
        await editorService.openEditor(
          (existing ?? track(new SubagentEditorInput(sessionId))) as never,
          { pinned: true } as never,
        );
      },
      dispose() {
        for (const entry of registrations.splice(0)) entry.dispose();
        // The memo goes with them, or a torn-down-and-restarted workbench gets dead registrations back.
        registration = undefined;
      },
    };
  })().catch((err: unknown) => {
    // Not cached: `??=` would hand the same failure to every later caller for the life of the page.
    registration = undefined;
    throw err;
  });
  return registration;
}

/** Open (or focus) a subagent's tab. Resolves once the editor is open; a no-op without a workbench. */
export async function openSubagentEditor(sessionId: string): Promise<void> {
  await (await registerSubagentPane()).open(sessionId);
}
